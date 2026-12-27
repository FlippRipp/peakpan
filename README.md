# PeakPan

**Interactive mountain video-pan viewer with elevation-based DEM skyline alignment, peak identification, and viewpoint-to-viewpoint pins.**

Built for **Google Pixel pan videos** (and any phone panning MP4/MOV clips) instead of stitched static panoramas — so clouds drift, light shimmers, and video quality stays crisp while 3D pins glide accurately across distant summits.

## Key Features

- **Pixel MP4 GPS Auto-Extraction (100% client-side):** Parses ISO-6709 GPS coordinates (`©xyz` / `loci` / QuickTime `meta` atoms) directly from the MP4 `moov` header without uploading videos to any server.
- **Optical Video-Pan Motion Tracking:** Tracks frame-to-frame horizontal and vertical camera rotation across sampled keyframes using normalized cross-correlation on terrain bands (ignoring moving sky/clouds), handling variable pan speeds or pauses.
- **Real Elevation Data (DEM) & 360° Skyline Synthesis:** Loads public AWS/Mapzen Terrarium elevation PNG tiles (`z=11`) with a built-in Gran Canaria topographic DEM fallback, rendering 360° outer horizons and layered internal mountain ridges.
- **Automatic DEM Skyline Alignment:** Extracts the mountain ridge boundary from your video frame via dynamic programming and slide-matches it against the 360° DEM horizon to estimate North heading and horizon pitch.
- **Interactive Visual Calibration:**
  - Drag the translucent green DEM ridge wireframe directly onto the mountains in the video.
  - Click any known peak or other viewpoint directly on the video frame to lock calibration.
  - Quick Pixel camera lens presets (`0.5× Ultrawide`, `1× Wide`, `2× Tele`).
- **Viewpoint-to-Viewpoint Jumping + Line-of-Sight Check:** Every other uploaded video pan appears as a live 3D floating pin with distance, elevation delta, and DEM ridge-occlusion detection. Clicking a pin jumps to that video pan and seeks to the frame looking back toward where you came from.
- **Built-in Gran Canaria Demo:** Explore four linked mountain viewpoints (*Roque Nublo*, *Pico de las Nieves*, *Roque Bentayga*, and *Cruz de Tejeda*) right away before dropping your own videos.

## Getting Started

```bash
npm install
npm run dev
```

Run tests and production typecheck/build:

```bash
npm test
npm run build
```

## Architecture

| Module | Purpose |
| :--- | :--- |
| `src/engine/geo.ts` | WGS84 → ENU conversion, Earth curvature & atmospheric refraction, full yaw/pitch/roll rectilinear pinhole projection, and single-point landmark calibration solver |
| `src/engine/mp4Metadata.ts` | Streaming ISO-BMFF/QuickTime box parser extracting Pixel `©xyz` GPS coordinates, duration, and creation timestamps |
| `src/engine/dem.ts` | AWS Terrarium DEM PNG tile decoder, Gran Canaria procedural DEM fallback, 360° horizon & multi-layer ridge raycaster, line-of-sight visibility check, and OpenStreetMap peak lookup |
| `src/engine/motionTracker.ts` | Multi-frame normalized cross-correlation pan motion tracker producing `(deltaYaw, deltaPitch)` keyframes |
| `src/engine/skylineMatcher.ts` | Dynamic-programming mountain skyline extractor and robust trimmed-L1 360° DEM horizon matcher |
| `src/components/VideoPanViewport.tsx` | Full-bleed video/DEM viewport with drag-to-scrub, drag-to-align, wireframe overlay, and floating 3D pins |
