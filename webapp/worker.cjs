// Child process that does the actual upscaling (forked by server.cjs).
//
// Why a separate process: tfjs-node runs its kernels synchronously on the
// calling thread, and UpscalerJS's per-patch `yield`s only hand control to the
// microtask queue, never back to the event loop. In-process, Express could not
// answer a single progress request until a whole job finished.
//
// Protocol (process.send):
//   in : { type: 'job', id, zipPath, outPath }
//   out: { type: 'progress', id, done, current, currentProgress }
//        { type: 'finished', id, failed }
//        { type: 'failed', id, error }

const fs = require('fs');
const path = require('path');
const { createRequire } = require('node:module');
const AdmZip = require('adm-zip');
const { imageEntries, outputEntryName } = require('./zip-utils.cjs');

// @tensorflow/tfjs-node 4.22 calls util.isNullOrUndefined, which Node removed
// (present on Node 22, gone on 24+). Without this every upscale fails with
// "util_1.isNullOrUndefined is not a function". Must run before tfjs-node loads.
const util = require('util');
if (typeof util.isNullOrUndefined !== 'function') {
  util.isNullOrUndefined = (value) => value === null || value === undefined;
}

// Load tfjs-node through upscaler's own resolution so both share one tf instance
// (same pattern as upscale.cjs).
const upscalerRequire = createRequire(require.resolve('upscaler/node'));
const tf = upscalerRequire('@tensorflow/tfjs-node');
const Upscaler = require('upscaler/node');
const model = require('@upscalerjs/esrgan-slim/4x');

const upscaler = new Upscaler({ model });

async function run({ id, zipPath, outPath }) {
  const entries = imageEntries(new AdmZip(zipPath));
  const out = new AdmZip();
  const used = new Set();
  const failed = [];
  let lastSent = 0;

  const report = (done, current, currentProgress, force) => {
    const now = Date.now();
    if (!force && now - lastSent < 250) return; // throttle IPC
    lastSent = now;
    process.send({ type: 'progress', id, done, current, currentProgress });
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    report(i, entry.entryName, 0, true);
    let image;
    let result;
    try {
      image = tf.node.decodeImage(entry.getData(), 3);
      result = await upscaler.upscale(image, {
        output: 'tensor',
        patchSize: 64,
        padding: 5,
        progress: (amount) => report(i, entry.entryName, amount),
      });
      const png = await tf.node.encodePng(result);
      out.addFile(outputEntryName(entry.entryName, used), Buffer.from(png));
    } catch (err) {
      console.error(`[${id}] Failed ${entry.entryName}:`, err.message);
      failed.push({ file: entry.entryName, error: err.message });
    } finally {
      image?.dispose();
      result?.dispose();
    }
  }
  report(entries.length, null, 0, true);

  if (failed.length === entries.length) {
    throw new Error('None of the images could be upscaled.');
  }
  if (failed.length) {
    out.addFile('FAILED.txt', Buffer.from(failed.map((f) => `${f.file}: ${f.error}`).join('\n') + '\n'));
  }
  await out.writeZipPromise(outPath);
  return failed;
}

process.on('message', async (msg) => {
  if (msg?.type !== 'job') return;
  try {
    const failed = await run(msg);
    process.send({ type: 'finished', id: msg.id, failed });
  } catch (err) {
    process.send({ type: 'failed', id: msg.id, error: err.message });
  } finally {
    fs.rm(msg.zipPath, { force: true }, () => {});
  }
});

process.send({ type: 'ready' });
