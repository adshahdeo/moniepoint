const fs = require('fs').promises;
const path = require('path');

/**
 * Configuration constants for the KVStore
 * @type {Object}
 */
const DATA_DIR = './data';
const WAL_FILE = path.join(DATA_DIR, 'wal.jsonl');
const SSTABLE_DIR = path.join(DATA_DIR, 'sstable');
const SSTABLE_PREFIX = 'sst';
const FLUSH_THRESHOLD = 1000;

/**
 * Crash-safe persistent Key/Value store using LSM-tree architecture (Bitcask + SSTables).
 * Features: WAL for crash recovery, memtable for fast reads, SSTables for >RAM datasets.
 * Network-ready via HTTP server. Moniepoint take-home implementation.
 */
class KVStore {
  /**
   * Initialize KVStore with empty memIndex, WAL file descriptor, and load existing data.
   */
  constructor() {
    this.memIndex = new Map();        // In-memory index: key -> {value, ts, deleted}
    this.walFd = null;                // Write-ahead log file descriptor
    this.writeCount = 0;              // Count for flush triggering
    this.sstables = [];               // Array of {filename, index: Map<key,offset>}
    
    this.ensureDir();
    this.openWAL();
    this.loadSSTables();
    this.replayWAL();
  }

  /**
   * Ensure data directories exist (idempotent).
   * @returns {Promise<void>}
   */
  async ensureDir() {
    try { await fs.mkdir(DATA_DIR, { recursive: true }); } catch {}
    try { await fs.mkdir(SSTABLE_DIR, { recursive: true }); } catch {}
  }

  /**
   * Open WAL file in append mode for crash-safe writes.
   * @returns {Promise<void>}
   */
  async openWAL() {
    this.walFd = await fs.open(WAL_FILE, 'a+');
  }

  /**
   * Append operation to WAL (write-ahead log) for crash recovery.
   * @param {string} key - Key to store
   * @param {any} value - Value to store (null for delete)
   * @param {'put'|'delete'} type - Operation type
   * @returns {Promise<void>}
   */
  async appendWAL(key, value, type) {
    const entry = JSON.stringify({key, value, type, ts: Date.now()}) + '\n';
    await this.walFd.write(entry);
    await this.walFd.sync();  // fsync for durability
  }

  /**
   * Put key-value pair. Appends to WAL + updates memIndex.
   * Triggers flush if threshold reached.
   * @param {string} key - Key to store
   * @param {any} value - Value to store
   * @returns {Promise<void>}
   */
  async put(key, value) {
    await this.appendWAL(key, value, 'put');
    this.memIndex.set(key, {value, ts: Date.now(), deleted: false});
    this.writeCount++;
    if (this.writeCount >= FLUSH_THRESHOLD) await this.flush();
  }

  /**
   * Delete key. Appends tombstone to WAL + marks deleted in memIndex.
   * @param {string} key - Key to delete
   * @returns {Promise<void>}
   */
  async delete(key) {
    await this.appendWAL(key, null, 'delete');
    this.memIndex.set(key, {value: null, ts: Date.now(), deleted: true});
    this.writeCount++;
    if (this.writeCount >= FLUSH_THRESHOLD) await this.flush();
  }

  /**
   * Read value by key. Checks memIndex first, then SSTables (newest→oldest).
   * @param {string} key - Key to read
   * @returns {Promise<any|null>} Value or null if not found/deleted
   */
  async get(key) {
    let entry = this.memIndex.get(key);
    if (entry !== undefined) return entry.deleted ? null : entry.value;

    // Scan SSTables from newest to oldest (latest value wins)
    for (let i = this.sstables.length - 1; i >= 0; i--) {
      const sst = this.sstables[i];
      if (sst && sst.index && typeof sst.index.has === 'function' && sst.index.has(key)) {
        const offset = sst.index.get(key);
        const data = await fs.readFile(sst.filename);
        const line = data.toString().split('\n')[offset];
        const parsed = JSON.parse(line);
        if (!parsed.deleted) return parsed.value;
      }
    }
    return null;
  }

  /**
   * Read all key-value pairs in lexicographical range [startKey, endKey].
   * Scans memIndex + SSTables, deduplicates by key, returns sorted.
   * @param {string} startKey - Inclusive start key
   * @param {string} endKey - Inclusive end key  
   * @returns {Promise<Array<{key: string, value: any}>>} Sorted range results
   */
  async readRange(startKey, endKey) {
    const result = [];
    const visited = new Set();

    // 1. Scan memIndex for keys in range
    for (const [key, entry] of this.memIndex) {
      if (key >= startKey && key <= endKey && !entry.deleted && !visited.has(key)) {
        result.push({ key, value: entry.value });
        visited.add(key);
      }
    }

    // 2. Scan SSTables from newest to oldest
    for (let i = this.sstables.length - 1; i >= 0; i--) {
      const sst = this.sstables[i];
      if (sst && sst.index && typeof sst.index.has === 'function' && sst.index.has(key)) {
        if (key >= startKey && key <= endKey && !visited.has(key)) {
          try {
            const data = await fs.readFile(sst.filename);
            const lines = data.toString().split('\n');
            const lineData = lines[offset];
            if (lineData) {
              const parsed = JSON.parse(lineData);
              if (!parsed.deleted) {
                result.push({ key, value: parsed.value });
                visited.add(key);
              }
            }
          } catch (e) {
            // Skip corrupted SSTable entries
          }
        }
      }
    }

    return result.sort((a, b) => a.key.localeCompare(b.key));
  }

  /**
   * Batch put multiple key-value pairs from JSON object.
   * Parallel writes for high throughput (WAL-safe).
   * @param {Object} batchData - {key1: value1, key2: value2, ...}
   * @returns {Promise<void>}
   */
  async batchPut(batchData) {
    const entries = Object.entries(batchData);
    await Promise.all(entries.map(([key, value]) => this.put(key, value)));
  }

  /**
   * Flush memIndex to new SSTable, truncate WAL, reset counters.
   * Creates sorted, immutable SSTable with sparse index.
   * @returns {Promise<void>}
   */
  async flush() {
    const sorted = Array.from(this.memIndex.entries())
      .filter(([,e]) => !e.deleted)
      .sort((a,b) => a[0].localeCompare(b[0]));
    
    const filename = path.join(SSTABLE_DIR, `${SSTABLE_PREFIX}-${Date.now()}.jsonl`);
    let offset = 0;
    const index = new Map();
    
    for (const [key, entry] of sorted) {
      const line = JSON.stringify({key, value: entry.value, ts: entry.ts, deleted: false}) + '\n';
      await fs.appendFile(filename, line);
      index.set(key, offset);
      offset += Buffer.byteLength(line);
    }
    
    this.sstables.push({filename, index});
    await fs.truncate(WAL_FILE, 0);  // Clear WAL after successful flush
    this.writeCount = 0;
  }

  /**
   * Load existing SSTables on startup (simplified - needs index rebuild).
   * @returns {Promise<void>}
   */
  async loadSSTables() {
    const files = await fs.readdir(SSTABLE_DIR);
    this.sstables = files
      .filter(f => f.startsWith(SSTABLE_PREFIX))
      .sort()
      .reverse()
      .map(async (f) => {
        const filename = path.join(SSTABLE_DIR, f);
        return {filename, index: new Map()};  // TODO: rebuild index from file
      });
  }

  /**
   * Replay WAL on startup to recover un-flushed memIndex state.
   * @returns {Promise<void>}
   */
  async replayWAL() {
    try {
      const data = await fs.readFile(WAL_FILE, 'utf8');
      const lines = data.trim().split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.type === 'put') {
          this.memIndex.set(entry.key, {value: entry.value, ts: entry.ts, deleted: false});
        } else {
          this.memIndex.set(entry.key, {value: null, ts: entry.ts, deleted: true});
        }
      }
    } catch (e) {
      // No WAL or empty - safe to ignore
    }
  }
}

module.exports = KVStore;
