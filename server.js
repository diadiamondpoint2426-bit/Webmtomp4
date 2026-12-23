const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const app = express();
const PORT = parseInt(process.env.PORT || '10000', 10);
const MAX_FILE_MB = parseInt(process.env.MAX_FILE_MB || '150', 10);
const TMP_DIR = path.join(os.tmpdir(), 'webm2mp4_jobs');

fs.mkdirSync(TMP_DIR, { recursive: true });

app.use(cors({
  origin: '*',
  exposedHeaders: ['Content-Disposition', 'X-Original-Size', 'X-Output-Size', 'X-Convert-Time-Ms']
}));

// Stream uploads directly to disk (keeps server RAM ultra-low even on 512MB Free Tier)
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TMP_DIR),
  filename: (_req, file, cb) => {
    const id = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname || '.webm').replace(/[^a-zA-Z0-9.]/g, '') || '.webm';
    cb(null, `in_${id}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024 }
});

function safeUnlink(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

// Cleanup any orphan temp files older than 20 minutes
setInterval(() => {
  const cutoff = Date.now() - 20 * 60 * 1000;
  fs.readdir(TMP_DIR, (err, entries) => {
    if (err || !entries) return;
    for (const name of entries) {
      const full = path.join(TMP_DIR, name);
      fs.stat(full, (sErr, st) => {
        if (!sErr && st && st.mtimeMs < cutoff) safeUnlink(full);
      });
    }
  });
}, 10 * 60 * 1000);

// Health Check Endpoint (also wakes Render free tier)
app.get('/api/health', (_req, res) => {
  execFile('ffmpeg', ['-version'], { timeout: 5000 }, (err, stdout) => {
    if (err) {
      return res.status(500).json({ ok: false, error: 'FFmpeg not found on server' });
    }
    const firstLine = String(stdout || '').split('\n')[0] || 'ffmpeg ready';
    res.json({ ok: true, ffmpeg: firstLine, maxFileMb: MAX_FILE_MB });
  });
});

app.get('/', (_req, res) => {
  res.json({
    service: 'WebM to MP4 Pro Backend API',
    status: 'running',
    endpoints: ['GET /api/health', 'POST /api/convert']
  });
});

// Main Video / Audio Conversion Endpoint
app.post('/api/convert', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No video file uploaded.' });
  }

  const startMs = Date.now();
  const inputPath = req.file.path;
  const originalSize = req.file.size;
  const origBase = path.basename(req.file.originalname || 'video', path.extname(req.file.originalname || ''))
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 60) || 'video';

  const mode = String(req.body.mode || 'convert');           // convert | compress | trim | audio
  const quality = String(req.body.quality || 'medium');      // high | medium | low | ultralight
  const resolution = String(req.body.resolution || '720');   // original | 1080 | 720 | 480 | 360
  const fps = String(req.body.fps || 'original');            // original | 30 | 24
  const rotate = parseInt(String(req.body.rotate || '0'), 10);
  const flip = String(req.body.flip || 'false') === 'true';
  const mute = String(req.body.mute || 'false') === 'true';
  const audioFormat = String(req.body.audioFormat || 'mp3'); // mp3 | aac | wav
  const trimStart = parseFloat(String(req.body.trimStart || '0')) || 0;
  const trimEnd = parseFloat(String(req.body.trimEnd || '0')) || 0;

  const jobId = crypto.randomBytes(6).toString('hex');
  let outExt = 'mp4';
  let outMime = 'video/mp4';

  if (mode === 'audio') {
    if (audioFormat === 'wav') { outExt = 'wav'; outMime = 'audio/wav'; }
    else if (audioFormat === 'aac') { outExt = 'm4a'; outMime = 'audio/mp4'; }
    else { outExt = 'mp3'; outMime = 'audio/mpeg'; }
  }

  const outputPath = path.join(TMP_DIR, `out_${jobId}.${outExt}`);
  const downloadName = `${origBase}_${mode === 'compress' ? 'compressed' : 'converted'}.${outExt}`;

  // Build safe FFmpeg arguments array (no shell execution)
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];

  if (mode === 'trim' && trimStart > 0.05) {
    args.push('-ss', trimStart.toFixed(2));
  }

  args.push('-i', inputPath);

  if (mode === 'trim' && trimEnd > trimStart + 0.1) {
    args.push('-t', (trimEnd - trimStart).toFixed(2));
  }

  if (mode === 'audio') {
    args.push('-vn');
    if (audioFormat === 'wav') {
      args.push('-acodec', 'pcm_s16le', '-ar', '44100');
    } else if (audioFormat === 'aac') {
      args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
    } else {
      args.push('-c:a', 'libmp3lame', '-b:a', '128k');
    }
  } else {
    const crfMap = { high: '21', medium: '25', low: '29', ultralight: '33' };
    const crf = crfMap[quality] || '25';
    const vf = [];

    if (['1080', '720', '480', '360'].includes(resolution)) {
      vf.push(`scale=-2:'min(${resolution},ih)'`);
    } else {
      vf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }

    if (mode === 'trim') {
      if (rotate === 90) vf.push('transpose=1');
      else if (rotate === 180) vf.push('transpose=1,transpose=1');
      else if (rotate === 270) vf.push('transpose=2');
      if (flip) vf.push('hflip');
    }

    if (vf.length > 0) args.push('-vf', vf.join(','));
    if (['30', '24'].includes(fps)) args.push('-r', fps);

    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', crf,
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart'
    );

    if (mute) {
      args.push('-map', '0:v:0', '-an');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k');
    }
  }

  args.push(outputPath);

  const ff = spawn('ffmpeg', args);
  let stderrLog = '';

  ff.stderr.on('data', (chunk) => {
    stderrLog += chunk.toString();
    if (stderrLog.length > 2000) stderrLog = stderrLog.slice(-2000);
  });

  // Kill FFmpeg if client disconnects early
  req.on('close', () => {
    if (!res.writableEnded && ff.exitCode === null) {
      try { ff.kill('SIGKILL'); } catch {}
      safeUnlink(inputPath);
      safeUnlink(outputPath);
    }
  });

  ff.on('error', (err) => {
    safeUnlink(inputPath);
    safeUnlink(outputPath);
    if (!res.headersSent) {
      res.status(500).json({ error: `FFmpeg failed to start: ${err.message}` });
    }
  });

  ff.on('close', (code) => {
    safeUnlink(inputPath);
    if (code !== 0 || !fs.existsSync(outputPath)) {
      safeUnlink(outputPath);
      if (!res.headersSent) {
        return res.status(500).json({
          error: 'Conversion failed on server.',
          detail: stderrLog.trim().slice(0, 300)
        });
      }
      return;
    }

    const outStats = fs.statSync(outputPath);
    const elapsedMs = Date.now() - startMs;

    res.setHeader('Content-Type', outMime);
    res.setHeader('Content-Length', String(outStats.size));
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('X-Original-Size', String(originalSize));
    res.setHeader('X-Output-Size', String(outStats.size));
    res.setHeader('X-Convert-Time-Ms', String(elapsedMs));

    const stream = fs.createReadStream(outputPath);
    stream.pipe(res);
    res.on('finish', () => safeUnlink(outputPath));
    res.on('close', () => safeUnlink(outputPath));
    stream.on('error', () => safeUnlink(outputPath));
  });
});

// Multer error handler
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File too large. Max allowed size is ${MAX_FILE_MB} MB.` });
  }
  res.status(500).json({ error: err ? err.message : 'Server error' });
});

app.listen(PORT, () => {
  console.log(`WebM2MP4 Pro Backend listening on port ${PORT} (Max file: ${MAX_FILE_MB}MB)`);
});
