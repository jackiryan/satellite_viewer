// workerPool.js
import Worker from './satelliteWorker.js?worker';

export class WorkerPool {
    constructor(numWorkers = navigator.hardwareConcurrency || 4) {
        this.workers = [];
        this.workQueue = new Map(); // Maps group URLs to worker indices
        this.currentWorkerIndex = 0;

        // Initialize workers
        for (let i = 0; i < numWorkers; i++) {
            const worker = new Worker();
            worker.onmessage = this.handleWorkerMessage.bind(this, i);
            this.workers.push({
                worker: worker,
                groups: new Set(), // Keep track of which groups this worker handles
                busy: false
            });
        }

        this.messageCallbacks = new Map(); // For storing callbacks by group

        // The latest call to resume() while its answers are still coming in, as
        // { id, waiting, done }, or null
        this.resuming = null;
        this.resumeCount = 0;
    }

    // Register a callback for a specific group
    registerCallback(groupUrl, callback) {
        this.messageCallbacks.set(groupUrl, callback);
    }

    // Handle messages from any worker in the pool
    handleWorkerMessage(workerIndex, event) {
        const { type, payload } = event.data;

        // Find the callback for this group
        if (type === 'eventLoopStarted') {
            const callback = this.messageCallbacks.get(payload);
            if (callback) {
                callback(event.data);
            }
        } else if (type === 'posVel') {
            const callback = this.messageCallbacks.get(payload.group);
            if (callback) {
                callback(event.data);
            }
        } else if (type === 'resumed') {
            const resuming = this.resuming;
            if (resuming !== null && payload === resuming.id && --resuming.waiting === 0) {
                this.resuming = null;
                resuming.done();
            }
        }
    }

    // Stop every worker's updates, for as long as the page is hidden
    pause() {
        this.resuming = null;
        this.broadcast({ action: 'pause' });
    }

    // Start them again. Each worker works its positions out for the present at once, and
    // done() is called when all of them have (not at all if pause() is called before then).
    resume(done) {
        this.resuming = { id: ++this.resumeCount, waiting: this.workers.length, done };
        this.broadcast({ action: 'resume', data: { id: this.resuming.id } });
    }

    // Assign a group to the least busy worker
    getLeastBusyWorker() {
        let minGroups = Infinity;
        let selectedWorker = 0;

        this.workers.forEach((workerInfo, index) => {
            if (workerInfo.groups.size < minGroups) {
                minGroups = workerInfo.groups.size;
                selectedWorker = index;
            }
        });

        return selectedWorker;
    }

    // Send a message to the appropriate worker for a group
    postMessage(groupUrl, message) {
        let workerIndex;

        // If this group is already assigned to a worker, use that worker
        if (this.workQueue.has(groupUrl)) {
            workerIndex = this.workQueue.get(groupUrl);
        } else {
            // Assign to the least busy worker
            workerIndex = this.getLeastBusyWorker();
            this.workQueue.set(groupUrl, workerIndex);
            this.workers[workerIndex].groups.add(groupUrl);
        }

        this.workers[workerIndex].worker.postMessage(message);
    }

    // Send a message to every worker in the pool, regardless of group assignment
    broadcast(message) {
        this.workers.forEach(workerInfo => {
            workerInfo.worker.postMessage(message);
        });
    }

    // Remove a group from a worker's assignments
    removeGroup(groupUrl) {
        if (this.workQueue.has(groupUrl)) {
            const workerIndex = this.workQueue.get(groupUrl);
            this.workers[workerIndex].groups.delete(groupUrl);
            this.workQueue.delete(groupUrl);
            this.messageCallbacks.delete(groupUrl);
        }
    }

    // Terminate all workers in the pool
    terminate() {
        this.workers.forEach(workerInfo => {
            workerInfo.worker.terminate();
        });
        this.workers = [];
        this.workQueue.clear();
        this.messageCallbacks.clear();
    }
}