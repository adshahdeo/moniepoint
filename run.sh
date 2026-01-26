#!/bin/bash

# run.sh - FAST startup + GUARANTEED cleanup + logs on termination
NODE1_DIR="node1"
PORTS=(3001 3002 3003 3004 3005)
PIDS=()
LB_PID=""
SCRIPT_PID=$$

log() {
    echo "[$(date '+%H:%M:%S')] $1" >&2
}

# 🔥 TERMINATION HANDLER - ALWAYS RUNS
cleanup_and_exit() {
    log "=== TERMINATION DETECTED (PID $SCRIPT_PID) ==="
    kill_all_services
    log "=== CLEANUP COMPLETE ==="
    exit 0
}

# Catch ALL termination signals
trap cleanup_and_exit INT TERM EXIT

cleanup_dirs() {
    log "Deleting node2-node5 directories..."
    for i in {2..5}; do
        if [ -d "node$i" ]; then
            rm -rf "node$i" && log "Deleted node$i"
        fi
    done
    log "Only node1 remains"
}

create_node_copies() {
    log "Copying node1 → node2-node5..."
    [[ -d "$NODE1_DIR" ]] || { log "ERROR: node1 missing"; exit 1; }
    
    for i in {2..5}; do
        rm -rf "node$i"
        cp -r "$NODE1_DIR" "node$i" &
    done
    wait
    log "All replicas created"
}

add_health_endpoint() {
    log "Adding health endpoints..."
    HEALTH_ROUTE='router.get("/health",(req,res)=>{res.json({status:"healthy",port:process.env.PORT||3001})});'
    
    for i in {1..5}; do
        [[ -f "node$i/routes/index.js" ]] || continue
        grep -q "/health" "node$i/routes/index.js" 2>/dev/null || {
            sed -i "/module.exports/i $HEALTH_ROUTE" "node$i/routes/index.js"
        } &
    done
    wait
}

start_replicas_fast() {
    log "Starting replicas FAST..."
    add_health_endpoint
    
    for i in {0..4}; do
        PORT=${PORTS[$i]}
        NODE_DIR="node$((i+1))"
        
        cd "$NODE_DIR" || continue
        # FIXED: Log files in ROOT directory
        PORT=$PORT nohup npm start > "../service-$PORT.log" 2>&1 &
        PIDS[$i]=$!
        cd ..
        log "node$((i+1)): PID ${PIDS[$i]} (logs: service-$PORT.log)"
        sleep 1
    done
}

start_load_balancer_fast() {
    log "Starting load balancer..."
    cd load-balancer || { log "ERROR: load-balancer missing"; exit 1; }
    npm install >/dev/null 2>&1
    nohup npm start > "../load-balancer.log" 2>&1 &
    LB_PID=$!
    cd ..
    log "Load balancer: PID $LB_PID (logs: load-balancer.log)"
}

wait_services_quick() {
    log "Quick health check (max 10s)..."
    for i in {1..5}; do
        local healthy=0
        for port in "${PORTS[@]}"; do
            if curl -s --max-time 1 "http://localhost:$port/health" >/dev/null 2>&1; then
                ((healthy++))
            fi
        done
        log "Replicas ready: $healthy/5"
        [ $healthy -ge 3 ] && log "Minimum healthy replicas ready!" && return 0
        sleep 2
    done
    log "Starting with available replicas..."
}

tail_all_logs() {
    log "=== LIVE LOGS ==="
    log "tail -f load-balancer.log service-*.log"
    tail -f load-balancer.log service-*.log 2>/dev/null &
    wait
}

kill_all_services() {
    log "=== SHUTDOWN SEQUENCE ==="
    
    # Kill load balancer
    if kill -0 $LB_PID 2>/dev/null; then
        kill $LB_PID 2>/dev/null && log "Load balancer killed (PID $LB_PID)"
        sleep 1
        kill -9 $LB_PID 2>/dev/null
    fi
    
    # Kill tracked replica PIDs
    for i in "${!PIDS[@]}"; do
        if kill -0 ${PIDS[$i]} 2>/dev/null; then
            kill ${PIDS[$i]} 2>/dev/null && log "Replica ${PORTS[$i]} killed (PID ${PIDS[$i]})"
            sleep 0.5
            kill -9 ${PIDS[$i]} 2>/dev/null
        fi
    done
    
    # Port-based cleanup
    for port in "${PORTS[@]}"; do
        pids=$(lsof -ti:$port 2>/dev/null)
        if [ -n "$pids" ]; then
            echo $pids | xargs -r kill -9 2>/dev/null
            log "Force killed port $port"
        fi
    done
    
    # Final npm cleanup
    pkill -f "npm start" 2>/dev/null && log "NPM processes cleaned up"
    
    sleep 2
    cleanup_dirs
}

monitor_failover() {
    log "Failover simulation started (Ctrl+C to stop)"
    while true; do
        sleep 240
        local idx=$((RANDOM % 5))
        log "Simulating node$((idx+1)) failure..."
        kill ${PIDS[$idx]} 2>/dev/null
        sleep 5
        
        # Restart failed node
        cd "node$((idx+1))"
        PORT=${PORTS[$idx]} nohup npm start > "../service-${PORTS[$idx]}.log" 2>&1 &
        PIDS[$idx]=$!
        cd ..
        log "node$((idx+1)) restarted (PID ${PIDS[$idx]})"
    done
}

show_status() {
    log "=== CLUSTER STATUS ==="
    local healthy=0
    for port in "${PORTS[@]}"; do
        if curl -s --max-time 1 "http://localhost:$port/health" >/dev/null 2>&1; then
            log "✓ Port $port: healthy"
            ((healthy++))
        else
            log "✗ Port $port: down"
        fi
    done
    
    lb_status=$(curl -s --max-time 1 "http://localhost:3000/health" >/dev/null 2>&1 && echo "healthy" || echo "down")
    log "Load balancer (3000): $lb_status"
    log "Replicas healthy: $healthy/5"
}

case "$1" in
    "start")
        create_node_copies
        start_replicas_fast
        start_load_balancer_fast
        wait_services_quick
        show_status
        log "Use 'logs' for live logs or Ctrl+C for clean shutdown"
        monitor_failover
        ;;
    "stop")
        kill_all_services
        ;;
    "logs")
        tail_all_logs
        ;;
    "status")
        show_status
        ;;
    "test")
        log "=== API TEST ==="
        curl -s -X PUT "http://localhost:3000/put?key=test&value=123" && echo "✓ PUT OK" || echo "✗ PUT failed"
        sleep 1
        curl -s "http://localhost:3000/read?key=test" && echo "✓ READ OK" || echo "✗ READ failed"
        ;;
    *)
        echo "Usage: $0 {start|stop|logs|status|test}"
        echo "  start  - Full cluster + monitoring"
        echo "  stop   - Clean shutdown + delete replicas"
        echo "  logs   - Live tail all logs"
        echo "  status - Health check"
        echo "  test   - API test"
        exit 1
        ;;
esac
