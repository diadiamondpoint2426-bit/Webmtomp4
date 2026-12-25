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
const TMP_DIR = path.join(os.tmpdir(), 'webm2mp4_super_jobs');
const FONT_PATH = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

fs.mkdirSync(TMP_DIR, { recursive: true });

app.use(cors({
  origin: '*',
  exposedHeaders: ['Content-Disposition', 'X-Original-Size', 'X-Output-Size', 'X-Convert-Time-Ms']
}));

// Keep 512MB Render Free Tier rock-solid: allow 1 heavy job at a time
let activeJobs = 0;
const MAX_CONCURRENT_JOBS = 1;

function acquireJob(res) {
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    res.status(429).json({ error: 'Server is busy with another job. Please retry in 10 seconds.' });
    return false;
  }
  activeJobs += 1;
  return true;
}

function releaseJob() {
  activeJobs = Math.max(0, activeJobs - 1);
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TMP_DIR),
  filename: (_req, file, cb) => {
    const id = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '') || '.bin';
    cb(null, `in_${id}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024 }
});

function safeUnlink(p) {
  if (!p) return;
  fs.rm(p, { recursive: true, force: true }, () => {});
}

// Periodic cleanup of orphan temp files older than 20 minutes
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

function runCommand(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (stdout.length > 50000) stdout = stdout.slice(-50000);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim().slice(0, 350) || `${cmd} exited with code ${code}`));
    });
  });
}

async function hasAudioStream(filePath) {
  try {
    const { stdout } = await runCommand('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=codec_type',
      '-of', 'csv=p=0',
      filePath
    ], 15000);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function escapeDrawtext(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .slice(0, 80);
}

// ==========================================
// HEALTH CHECK
// ==========================================
app.get('/api/health', (_req, res) => {
  execFile('ffmpeg', ['-version'], { timeout: 5000 }, (err, stdout) => {
    if (err) return res.status(500).json({ ok: false, error: 'FFmpeg missing' });
    const ffLine = String(stdout || '').split('\n')[0] || 'ffmpeg ready';
    res.json({
      ok: true,
      ffmpeg: ffLine,
      features: ['video-studio', 'doc-to-pdf', 'ocr-hin-eng', 'exact-kb'],
      maxFileMb: MAX_FILE_MB
    });
  });
});

app.get('/', (_req, res) => {
  res.json({
    service: 'WebM2MP4 Super Cloud Studio API v2.1',
    status: 'running',
    endpoints: ['GET /api/health', 'POST /api/convert', 'POST /api/doc-to-pdf', 'POST /api/ocr', 'POST /api/exact-kb']
  });
});

// ==========================================
// 1. VIDEO STUDIO (/api/convert)
// Modes: convert | compress | trim | audio | gif | frame | merge
// ==========================================
const videoUpload = upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'logo', maxCount: 1 },
  { name: 'video2', maxCount: 1 }
]);

app.post('/api/convert', videoUpload, async (req, res) => {
  const mainFile = req.files?.video?.[0];
  const logoFile = req.files?.logo?.[0];
  const clip2File = req.files?.video2?.[0];

  const cleanupInputs = () => {
    if (mainFile) safeUnlink(mainFile.path);
    if (logoFile) safeUnlink(logoFile.path);
    if (clip2File) safeUnlink(clip2File.path);
  };

  if (!mainFile) {
    cleanupInputs();
    return res.status(400).json({ error: 'No video file uploaded.' });
  }
  if (!acquireJob(res)) {
    cleanupInputs();
    return;
  }

  const startMs = Date.now();
  const jobId = crypto.randomBytes(6).toString('hex');
  let outputPath = '';

  try {
    const origBase = path.basename(mainFile.originalname || 'video', path.extname(mainFile.originalname || ''))
      .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50) || 'video';

    const mode = String(req.body.mode || 'convert');
    const quality = String(req.body.quality || 'medium');
    const resolution = String(req.body.resolution || '720');
    const fps = String(req.body.fps || 'original');
    const rotate = parseInt(String(req.body.rotate || '0'), 10);
    const flip = String(req.body.flip || 'false') === 'true';
    const mute = String(req.body.mute || 'false') === 'true';
    const audioFormat = String(req.body.audioFormat || 'mp3');
    const trimStart = parseFloat(String(req.body.trimStart || '0')) || 0;
    const trimEnd = parseFloat(String(req.body.trimEnd || '0')) || 0;
    const speed = Math.min(2.0, Math.max(0.5, parseFloat(String(req.body.speed || '1')) || 1));
    const denoise = String(req.body.denoise || 'false') === 'true';
    const volumeBoost = Math.min(3.0, Math.max(0.5, parseFloat(String(req.body.volumeBoost || '1')) || 1));
    const watermarkText = String(req.body.watermarkText || '').trim();
    const watermarkPos = String(req.body.watermarkPos || 'bottom-right');
    const frameTime = Math.max(0, parseFloat(String(req.body.frameTime || '1')) || 1);

    let outExt = 'mp4';
    let outMime = 'video/mp4';
    if (mode === 'audio') {
      if (audioFormat === 'wav') { outExt = 'wav'; outMime = 'audio/wav'; }
      else if (audioFormat === 'aac') { outExt = 'm4a'; outMime = 'audio/mp4'; }
      else { outExt = 'mp3'; outMime = 'audio/mpeg'; }
    } else if (mode === 'gif') {
      outExt = 'gif'; outMime = 'image/gif';
    } else if (mode === 'frame') {
      outExt = 'jpg'; outMime = 'image/jpeg';
    }

    outputPath = path.join(TMP_DIR, `out_${jobId}.${outExt}`);
    const downloadName = `${origBase}_${mode}.${outExt}`;
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];

    if (mode === 'frame') {
      // HD Frame Grabber
      args.push('-ss', frameTime.toFixed(2), '-i', mainFile.path, '-frames:v', '1', '-q:v', '2', outputPath);
    } else if (mode === 'gif') {
      // High-quality 5-second (or custom trim) GIF
      const gifDur = trimEnd > trimStart + 0.3 ? Math.min(12, trimEnd - trimStart) : 5;
      if (trimStart > 0.05) args.push('-ss', trimStart.toFixed(2));
      args.push(
        '-t', gifDur.toFixed(2),
        '-i', mainFile.path,
        '-vf', 'fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
        '-loop', '0',
        outputPath
      );
    } else if (mode === 'merge') {
      // Merge 2 Video Clips (Intro + Main Video) — handles mismatched audio or silent clips safely
      if (!clip2File) {
        throw new Error('Please select the second video clip (Clip 2) to merge.');
      }
      const targetH = ['1080', '720', '480', '360'].includes(resolution) ? parseInt(resolution, 10) : 720;
      const targetW = Math.round((targetH * 16) / 9);
      const wEven = targetW - (targetW % 2);
      const hEven = targetH - (targetH % 2);
      const scalePad = `scale=${wEven}:${hEven}:force_original_aspect_ratio=decrease,pad=${wEven}:${hEven}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30`;

      const [hasA1, hasA2] = await Promise.all([
        hasAudioStream(mainFile.path),
        hasAudioStream(clip2File.path)
      ]);

      if (hasA1 && hasA2) {
        args.push(
          '-i', mainFile.path,
          '-i', clip2File.path,
          '-filter_complex',
          `[0:v]${scalePad}[v0];[1:v]${scalePad}[v1];[0:a]aformat=sample_rates=44100:channel_layouts=stereo[a0];[1:a]aformat=sample_rates=44100:channel_layouts=stereo[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
          '-map', '[v]', '-map', '[a]',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
          outputPath
        );
      } else {
        args.push(
          '-i', mainFile.path,
          '-i', clip2File.path,
          '-filter_complex',
          `[0:v]${scalePad}[v0];[1:v]${scalePad}[v1];[v0][v1]concat=n=2:v=1:a=0[v]`,
          '-map', '[v]',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outputPath
        );
      }
    } else if (mode === 'audio') {
      if (trimStart > 0.05) args.push('-ss', trimStart.toFixed(2));
      args.push('-i', mainFile.path);
      if (trimEnd > trimStart + 0.1) args.push('-t', (trimEnd - trimStart).toFixed(2));
      args.push('-vn');

      const af = [];
      if (denoise) af.push('afftdn=nf=-25');
      if (Math.abs(volumeBoost - 1.0) > 0.05) af.push(`volume=${volumeBoost.toFixed(2)}`);
      if (Math.abs(speed - 1.0) > 0.05) af.push(`atempo=${speed.toFixed(2)}`);
      if (af.length > 0) args.push('-af', af.join(','));

      if (audioFormat === 'wav') args.push('-acodec', 'pcm_s16le', '-ar', '44100');
      else if (audioFormat === 'aac') args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
      else args.push('-c:a', 'libmp3lame', '-b:a', '128k');
      args.push(outputPath);
    } else {
      // Standard Convert / Compress / Trim / Speed / Voice Boost / Watermark
      if (trimStart > 0.05) args.push('-ss', trimStart.toFixed(2));
      args.push('-i', mainFile.path);
      if (logoFile) args.push('-i', logoFile.path);
      if (trimEnd > trimStart + 0.1) args.push('-t', (trimEnd - trimStart).toFixed(2));

      const crfMap = { high: '21', medium: '25', low: '29', ultralight: '33' };
      const crf = crfMap[quality] || '25';
      const vf = [];

      if (['1080', '720', '480', '360'].includes(resolution)) {
        vf.push(`scale=-2:'min(${resolution},ih)'`);
      } else {
        vf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
      }

      if (rotate === 90) vf.push('transpose=1');
      else if (rotate === 180) vf.push('transpose=1,transpose=1');
      else if (rotate === 270) vf.push('transpose=2');
      if (flip) vf.push('hflip');

      if (Math.abs(speed - 1.0) > 0.05) {
        vf.push(`setpts=${(1 / speed).toFixed(4)}*PTS`);
      }

      if (watermarkText) {
        const posMap = {
          'bottom-right': 'x=w-tw-18:y=h-th-18',
          'top-right': 'x=w-tw-18:y=18',
          'bottom-left': 'x=18:y=h-th-18',
          'center': 'x=(w-tw)/2:y=(h-th)/2'
        };
        const posExpr = posMap[watermarkPos] || posMap['bottom-right'];
        const safeTxt = escapeDrawtext(watermarkText);
        const fontOpt = fs.existsSync(FONT_PATH) ? `fontfile=${FONT_PATH}:` : '';
        vf.push(`drawtext=${fontOpt}text='${safeTxt}':fontcolor=white@0.88:fontsize=24:box=1:boxcolor=black@0.45:boxborderw=8:${posExpr}`);
      }

      const af = [];
      if (!mute) {
        if (denoise) af.push('afftdn=nf=-25');
        if (Math.abs(volumeBoost - 1.0) > 0.05) af.push(`volume=${volumeBoost.toFixed(2)}`);
        if (Math.abs(speed - 1.0) > 0.05) af.push(`atempo=${speed.toFixed(2)}`);
      }

      if (logoFile) {
        const overlayPos = {
          'bottom-right': 'W-w-16:H-h-16',
          'top-right': 'W-w-16:16',
          'bottom-left': '16:H-h-16',
          'center': '(W-w)/2:(H-h)/2'
        }[watermarkPos] || 'W-w-16:H-h-16';
        const vChain = vf.length ? `[0:v]${vf.join(',')}[base];` : '[0:v]null[base];';
        args.push(
          '-filter_complex',
          `${vChain}[1:v]scale=96:-1[wm];[base][wm]overlay=${overlayPos}[vout]`,
          '-map', '[vout]'
        );
      } else {
        if (vf.length > 0) args.push('-vf', vf.join(','));
        args.push('-map', '0:v:0');
      }

      if (['30', '24'].includes(fps)) args.push('-r', fps);

      args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', crf,
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart'
      );

      if (mute) {
        args.push('-an');
      } else {
        args.push('-map', '0:a:0?');
        if (af.length > 0) args.push('-af', af.join(','));
        args.push('-c:a', 'aac', '-b:a', '128k');
      }

      args.push(outputPath);
    }

    await runCommand('ffmpeg', args, 150000);
    cleanupInputs();

    if (!fs.existsSync(outputPath)) throw new Error('Output file not produced.');

    const outStats = fs.statSync(outputPath);
    res.setHeader('Content-Type', outMime);
    res.setHeader('Content-Length', String(outStats.size));
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.setHeader('X-Original-Size', String(mainFile.size));
    res.setHeader('X-Output-Size', String(outStats.size));
    res.setHeader('X-Convert-Time-Ms', String(Date.now() - startMs));

    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      safeUnlink(outputPath);
      releaseJob();
    };
    const stream = fs.createReadStream(outputPath);
    stream.pipe(res);
    res.on('finish', done);
    res.on('close', done);
  } catch (err) {
    cleanupInputs();
    safeUnlink(outputPath);
    releaseJob();
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'Video processing failed' });
    }
  }
});

// ==========================================
// 2. DOCUMENT TO PDF (LibreOffice Headless)
// ==========================================
app.post('/api/doc-to-pdf', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No document uploaded.' });
  if (!acquireJob(res)) { safeUnlink(req.file.path); return; }

  const startMs = Date.now();
  const jobId = crypto.randomBytes(6).toString('hex');
  const outDir = path.join(TMP_DIR, `lo_out_${jobId}`);
  const profileDir = path.join(TMP_DIR, `lo_prof_${jobId}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  try {
    await runCommand('libreoffice', [
      `-env:UserInstallation=file://${profileDir}`,
      '--headless',
      '--norestore',
      '--convert-to', 'pdf',
      '--outdir', outDir,
      req.file.path
    ], 120000);

    const produced = fs.readdirSync(outDir).find((f) => f.endsWith('.pdf'));
    if (!produced) throw new Error('LibreOffice did not generate a PDF.');

    const pdfPath = path.join(outDir, produced);
    const outStats = fs.statSync(pdfPath);
    const baseName = path.basename(req.file.originalname || 'document', path.extname(req.file.originalname || ''))
      .replace(/[^a-zA-Z0-9_-]/g, '_') || 'document';

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(outStats.size));
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
    res.setHeader('X-Original-Size', String(req.file.size));
    res.setHeader('X-Output-Size', String(outStats.size));
    res.setHeader('X-Convert-Time-Ms', String(Date.now() - startMs));

    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      safeUnlink(req.file.path);
      safeUnlink(outDir);
      safeUnlink(profileDir);
      releaseJob();
    };
    const stream = fs.createReadStream(pdfPath);
    stream.pipe(res);
    res.on('finish', done);
    res.on('close', done);
  } catch (err) {
    safeUnlink(req.file.path);
    safeUnlink(outDir);
    safeUnlink(profileDir);
    releaseJob();
    if (!res.headersSent) res.status(500).json({ error: err.message || 'Document conversion failed' });
  }
});

// ==========================================
// 3. HINDI + ENGLISH OCR SCANNER (Tesseract + pdftoppm)
// ==========================================
app.post('/api/ocr', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image or PDF uploaded.' });
  if (!acquireJob(res)) { safeUnlink(req.file.path); return; }

  const startMs = Date.now();
  const jobId = crypto.randomBytes(6).toString('hex');
  const workDir = path.join(TMP_DIR, `ocr_${jobId}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const allowedLangs = new Set(['hin+eng', 'eng', 'hin']);
    const lang = allowedLangs.has(String(req.body.lang)) ? String(req.body.lang) : 'hin+eng';
    const isPdf = (req.file.mimetype || '').includes('pdf') || path.extname(req.file.originalname || '').toLowerCase() === '.pdf';

    let imagePaths = [];
    if (isPdf) {
      // Convert first 5 pages of scanned PDF to PNGs (safe for 512MB RAM)
      const prefix = path.join(workDir, 'page');
      await runCommand('pdftoppm', ['-png', '-r', '180', '-f', '1', '-l', '5', req.file.path, prefix], 90000);
      imagePaths = fs.readdirSync(workDir)
        .filter((f) => f.endsWith('.png'))
        .sort()
        .map((f) => path.join(workDir, f));
    } else {
      imagePaths = [req.file.path];
    }

    if (imagePaths.length === 0) throw new Error('No readable pages found.');

    const texts = [];
    for (let i = 0; i < imagePaths.length; i++) {
      const { stdout } = await runCommand('tesseract', [imagePaths[i], 'stdout', '-l', lang, '--psm', '3'], 60000);
      if (imagePaths.length > 1) {
        texts.push(`--- Page ${i + 1} ---\n${stdout.trim()}`);
      } else {
        texts.push(stdout.trim());
      }
    }

    res.json({
      ok: true,
      lang,
      pages: imagePaths.length,
      elapsedMs: Date.now() - startMs,
      text: texts.join('\n\n')
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'OCR failed' });
  } finally {
    safeUnlink(req.file.path);
    safeUnlink(workDir);
    releaseJob();
  }
});

// ==========================================
// 4. EXACT KB COMPRESSOR (Govt Forms: Photo 20-50KB / PDF 100-200KB)
// ==========================================
app.post('/api/exact-kb', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  if (!acquireJob(res)) { safeUnlink(req.file.path); return; }

  const startMs = Date.now();
  const jobId = crypto.randomBytes(6).toString('hex');
  const targetKb = Math.min(5000, Math.max(10, parseFloat(String(req.body.targetKb || '50')) || 50));
  const isPdf = (req.file.mimetype || '').includes('pdf') || path.extname(req.file.originalname || '').toLowerCase() === '.pdf';
  const outExt = isPdf ? 'pdf' : 'jpg';
  const outMime = isPdf ? 'application/pdf' : 'image/jpeg';
  const outPath = path.join(TMP_DIR, `kb_${jobId}.${outExt}`);

  try {
    const pyScript = path.join(__dirname, 'exact_compress.py');
    await runCommand('python3', [pyScript, isPdf ? 'pdf' : 'image', req.file.path, outPath, String(targetKb)], 120000);

    if (!fs.existsSync(outPath)) throw new Error('Compression failed');
    const outStats = fs.statSync(outPath);
    const baseName = path.basename(req.file.originalname || 'file', path.extname(req.file.originalname || ''))
      .replace(/[^a-zA-Z0-9_-]/g, '_') || 'file';

    res.setHeader('Content-Type', outMime);
    res.setHeader('Content-Length', String(outStats.size));
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}_${Math.round(targetKb)}KB.${outExt}"`);
    res.setHeader('X-Original-Size', String(req.file.size));
    res.setHeader('X-Output-Size', String(outStats.size));
    res.setHeader('X-Convert-Time-Ms', String(Date.now() - startMs));

    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      safeUnlink(req.file.path);
      safeUnlink(outPath);
      releaseJob();
    };
    const stream = fs.createReadStream(outPath);
    stream.pipe(res);
    res.on('finish', done);
    res.on('close', done);
  } catch (err) {
    safeUnlink(req.file.path);
    safeUnlink(outPath);
    releaseJob();
    if (!res.headersSent) res.status(500).json({ error: err.message || 'Exact KB compression failed' });
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File too large. Max allowed is ${MAX_FILE_MB} MB.` });
  }
  res.status(500).json({ error: err ? err.message : 'Server error' });
});

app.listen(PORT, () => {
  console.log(`Super Cloud Studio Backend v2.1 running on port ${PORT}`);
});
