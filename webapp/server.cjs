// Express web app: upload a .zip of images, upscale each 4x with UpscalerJS
// (esrgan-slim/4x on tfjs-node), and download a .zip of the results.
// Finished zips are kept in <repo>/output_4x_zip.
//
// Run from the repo root:  pnpm webapp   (or: node webapp/server.cjs)
//
// The upscaling runs in a forked child (worker.cjs), one job at a time, so this
// process stays free to serve the page and progress polls.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const express = require('express');
const AdmZip = require('adm-zip');
const { imageEntries } = require('./zip-utils.cjs');

const PORT = Number(process.env.PORT) || 3000;
const MAX_IMAGES = 100;
const MAX_UPLOAD = process.env.MAX_UPLOAD || '1gb';
const OUTPUT_DIR = path.resolve(__dirname, '..', 'output_4x_zip');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'upscale-webapp-'));

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

/** @type {Map<string, any>} */
const jobs = new Map();
const queue = [];
let active = null; // job currently in the worker
let worker = null;

function publicJob(job) {
  return {
    id: job.id,
    status: job.status, // queued | processing | done | error
    total: job.total,
    done: job.done,
    current: job.current,
    currentProgress: job.currentProgress,
    position: job.status === 'queued' ? queue.indexOf(job) + 1 : 0,
    failed: job.failed,
    error: job.error,
    downloadUrl: job.status === 'done' ? `/api/jobs/${job.id}/download` : null,
    outputName: job.status === 'done' ? job.outputName : null,
  };
}

function safeStem(filename) {
  const stem = path.parse(filename || 'images').name.replace(/[^\w.-]+/g, '_').slice(0, 80);
  return stem || 'images';
}

function finish(job, fields) {
  Object.assign(job, fields, { current: null, currentProgress: 0 });
  fs.rm(job.zipPath, { force: true }, () => {});
  if (active === job) active = null;
  setImmediate(next);
}

function getWorker() {
  if (worker) return worker;
  worker = fork(path.join(__dirname, 'worker.cjs'));
  worker.on('message', (msg) => {
    const job = jobs.get(msg.id);
    if (!job) return;
    if (msg.type === 'progress') {
      job.done = msg.done;
      job.current = msg.current;
      job.currentProgress = msg.currentProgress;
    } else if (msg.type === 'finished') {
      finish(job, { status: 'done', done: job.total, failed: msg.failed });
      console.log(`[${job.id}] Saved ${job.outputPath}`);
    } else if (msg.type === 'failed') {
      finish(job, { status: 'error', error: msg.error });
      fs.rm(job.outputPath, { force: true }, () => {});
    }
  });
  worker.on('exit', (code, signal) => {
    worker = null;
    if (active) {
      console.error(`[${active.id}] Worker exited (${signal || code})`);
      finish(active, {
        status: 'error',
        error: `The upscaler process crashed (${signal || `exit code ${code}`}). An image may be too large for available memory.`,
      });
    }
  });
  return worker;
}

function next() {
  if (active || !queue.length) return;
  active = queue.shift();
  active.status = 'processing';
  getWorker().send({
    type: 'job',
    id: active.id,
    zipPath: active.zipPath,
    outPath: active.outputPath,
  });
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.post(
  '/api/jobs',
  express.raw({ type: () => true, limit: MAX_UPLOAD }),
  (req, res) => {
    if (!req.body || !req.body.length) {
      return res.status(400).json({ error: 'No file received.' });
    }
    let count;
    try {
      count = imageEntries(new AdmZip(req.body)).length;
    } catch {
      return res.status(400).json({ error: 'That file is not a valid zip archive.' });
    }
    if (!count) {
      return res.status(400).json({ error: 'No images (jpg, png, bmp, gif) found in the zip.' });
    }
    if (count > MAX_IMAGES) {
      return res.status(400).json({ error: `The zip has ${count} images; the limit is ${MAX_IMAGES}.` });
    }

    const id = crypto.randomUUID();
    const header = req.get('X-Filename');
    let original;
    try { original = header && decodeURIComponent(header); } catch { original = undefined; }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outputName = `${safeStem(original)}_4x_${stamp}.zip`;

    const job = {
      id,
      status: 'queued',
      total: count,
      done: 0,
      current: null,
      currentProgress: 0,
      failed: [],
      error: null,
      outputName,
      outputPath: path.join(OUTPUT_DIR, outputName),
      zipPath: path.join(TMP_DIR, `${id}.zip`),
    };
    fs.writeFileSync(job.zipPath, req.body);
    jobs.set(id, job);
    queue.push(job);
    res.status(202).json(publicJob(job));
    setImmediate(next);
  },
);

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(publicJob(job));
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done') return res.status(404).json({ error: 'Result not ready.' });
  res.download(job.outputPath, job.outputName);
});

// Upload-size and other errors as JSON.
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: `Upload is larger than ${MAX_UPLOAD}.` });
  }
  console.error(err);
  res.status(500).json({ error: 'Server error.' });
});

getWorker(); // load the model up front

app.listen(PORT, () => {
  console.log(`Upscaler web app on http://localhost:${PORT}`);
  console.log(`Result zips are saved to ${OUTPUT_DIR}`);
});

function cleanup() {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  process.exit();
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
