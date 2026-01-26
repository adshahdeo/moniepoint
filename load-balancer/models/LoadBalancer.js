const axios = require('axios');

const REPLICA_PORTS = [3001, 3002, 3003, 3004, 3005];
const replicas = REPLICA_PORTS.map(port => ({
  port,
  url: `http://localhost:${port}`,
  healthy: false
}));

let currentRoundRobinIndex = 0;
let master = null;

class SimpleLoadBalancer {
  constructor() {
    this.healthCheckInterval = setInterval(() => this.healthCheck(), 2000);
    this.init();
  }

  init() {
    this.healthCheck().then(() => this.electMaster());
  }

  async healthCheck() {
    const promises = replicas.map(async (replica) => {
      try {
        await axios.get(`${replica.url}/health`, { timeout: 1000 });
        replica.healthy = true;
      } catch {
        replica.healthy = false;
        if (replica.port === master?.port) {
          console.log(`Master ${replica.port} DOWN → electing new master`);
          await this.electMaster();
        }
      }
    });
    await Promise.allSettled(promises);
  }

  async electMaster() {
    const healthy = replicas.filter(r => r.healthy);
    if (healthy.length === 0) {
      master = null;
      return console.log('No healthy replicas');
    }
    
    master = healthy.reduce((max, r) => r.port > max.port ? r : max);
    console.log(`New MASTER: ${master.port}`);
  }

  getNextHealthyReplica() {
    const healthy = replicas.filter(r => r.healthy);
    if (healthy.length === 0) return null;
    
    const healthyIndex = currentRoundRobinIndex % healthy.length;
    const replica = healthy[healthyIndex];
    currentRoundRobinIndex = (currentRoundRobinIndex + 1) % healthy.length;
    
    return replica.url;
  }

  getMasterUrl() {
    return master?.healthy ? master.url : null;
  }

  getReplicas() {
    return replicas;
  }

  // STEP 1: Update master first
  async updateMaster(method, path, data = {}) {
    const masterUrl = this.getMasterUrl();
    if (!masterUrl) throw new Error('No healthy master');
    
    console.log(`Writing to MASTER ${master.port}${path}`);
    const response = await axios({
      method,
      url: `${masterUrl}${path}`,
      params: data,
      data
    });
    return response.data;
  }

  // STEP 2: Update all healthy replicas
  async updateReplicas(method, path, data = {}) {
    console.log(`Replicating to slaves with Promise.allSettled...`);
    
    const promises = this.getReplicas()
      .filter(r => r.healthy && r.port !== master.port)
      .map(replica =>
        axios({
          method,
          url: `${replica.url}${path}`,
          params: data,
          data,
          timeout: 1000
        }).then(() => ({
          status: 'fulfilled',
          replica: replica.port
        }))
        .catch(err => ({
          status: 'rejected',
          replica: replica.port,
          error: err.message
        }))
      );

    const results = await Promise.allSettled(promises);
    
    const successful = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.filter(r => r.status === 'rejected');
    
    console.log(`${successful}/${promises.length} replicas updated`);
    
    failed.forEach(f => {
      console.warn(`Replica ${f.value.replica} failed: ${f.value.error}`);
      const replica = replicas.find(r => r.port === f.value.replica);
      if (replica) replica.healthy = false;
    });
    
    return results;
  }

  // MAIN WRITE METHOD: Master → Replicas sync
  async writeToMaster(method, path, data = {}) {
    try {
      // 1. Update master first
      await this.updateMaster(method, path, data);
      
      // 2. Then update replicas
      await this.updateReplicas(method, path, data);
      
      return { success: true };
    } catch (error) {
      console.error('Write operation failed:', error.message);
      throw error;
    }
  }

  // READ from round-robin replica (no sync needed)
  async readFromReplica(path, params = {}) {
    const replicaUrl = this.getNextHealthyReplica();
    if (!replicaUrl) throw new Error('No healthy replicas');
    
    const response = await axios.get(`${replicaUrl}${path}`, { params });
    return response.data;
  }

  // DELETE: Master → Replicas sync (same pattern)
  async deleteFromMaster(path, data = {}) {
    return this.writeToMaster('DELETE', path, data);
  }
}

module.exports = SimpleLoadBalancer;
