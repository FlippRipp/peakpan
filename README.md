# PeakPan

**Interactive 3D hiking route reconstructor & mountain video-pan/photo viewer with OpenStreetMap walking-trail inference, DEM skyline alignment, and viewpoint-to-viewpoint pins.**

Designed for **Google Pixel pan videos** (`.mp4`/`.mov`) and **geotagged hiking photos** (`.jpg`/`.webp`), running 100% client-side in your browser—locally on your phone via **Termux**, on desktop, or hosted on Cloud Run.

## Key Features

- **3D Topo + Satellite Map (MapLibre GL + AWS Terrarium DEM):** Interactive 3D mountain terrain with a 1-click **Topo + Sat / Satellite / Topo** switcher, 3D/2D pitch toggle, live rotating camera FOV cone, and zero API keys required.
- **Walking Trail Inference from Your Photos & Videos:** Sorts your geotagged photos and Pixel pan videos chronologically, loads OpenStreetMap hiking trails (`highway=path | footway | track | bridleway | steps`) via Overpass API (with a built-in Gran Canaria *Sendero* fallback network), and runs elevation-weighted A* pathfinding to infer the trail you walked.
- **Distance Walked & Total Vertical Traversed:** Samples DEM elevation every ~30 m along the inferred trail with noise-filtered hysteresis smoothing to compute **3D walking distance**, **total vertical distance traversed (↑ + ↓)**, **ascent**, **descent**, and an interactive **Elevation Profile** synced to the 3D map.
- **Zero-Backend Pixel MP4 & JPEG EXIF Parsing:** Reads ISO-6709 GPS coordinates (`©xyz` / `loci` / `meta`) from MP4 headers and GPS, altitude, timestamp, compass bearing (`GPSImgDirection`), and 35mm focal-length FOV from JPEG EXIF headers directly in the browser.
- **Optical Video-Pan Tracking & Automatic DEM Skyline Alignment:** Tracks frame-to-frame pan rotation across variable-speed Pixel pan videos and matches mountain ridges against a 360° DEM horizon profile so floating pins lock onto every other stop along your walk and surrounding summits.
- **Viewpoint-to-Viewpoint Jumping + Line-of-Sight Check:** Click any numbered stop on the 3D map, elevation profile, or inside a photo/video to jump straight to that capture (video pans automatically seek to look back toward where you came from).

## Running Locally (Desktop or Android Termux)

```bash
# In Termux on Android:
# pkg update && pkg install git nodejs

git clone https://github.com/FlippRipp/peakpan.git
cd peakpan
npm install
npm run build && npm start   # serves on http://localhost:8080
```

For local development with hot reload, tests, and lint:

```bash
npm run dev
npm test
npm run lint
```

## Architecture

| Module | Purpose |
| :--- | :--- |
| `src/engine/trailRouter.ts` | OpenStreetMap Overpass walking-trail fetcher, Gran Canaria *Sendero* fallback network, elevation-weighted A* route reconstruction, and 3D distance / vertical gain & loss calculator |
| `src/engine/exifMetadata.ts` | Client-side JPEG EXIF binary parser extracting GPS, altitude, timestamp, compass bearing, and 35mm focal length → FOV |
| `src/engine/mp4Metadata.ts` | Streaming ISO-BMFF/QuickTime box parser extracting Pixel `©xyz` GPS coordinates, duration, and timestamps |
| `src/engine/dem.ts` | AWS Terrarium DEM PNG tile decoder, Gran Canaria procedural DEM fallback, 360° horizon & ridge synthesis, line-of-sight raycasting, and OSM peak lookup |
| `src/engine/geo.ts` | WGS84 → ENU conversion, Earth curvature & refraction, full yaw/pitch/roll pinhole projection, and single-point landmark calibration |
| `src/engine/motionTracker.ts` | Frame-to-frame normalized cross-correlation pan tracker producing `(deltaYaw, deltaPitch)` keyframes |
| `src/engine/skylineMatcher.ts` | Dynamic-programming mountain skyline extractor and robust 360° DEM horizon matcher |
| `src/components/HikeMap3D.tsx` | MapLibre GL 3D terrain map with **Topo + Sat / Satellite / Topo** switcher, glowing inferred route, clickable stops, and live camera FOV cone |
| `src/components/ElevationProfile.tsx` | Hike telemetry bar (Distance Walked, Total Vertical, Ascent, Descent, High Point) and interactive elevation profile chart |
| `src/components/VideoPanViewport.tsx` | Full-bleed video/photo/DEM viewport with drag-to-scrub, drag-to-align, ridge wireframe overlay, and floating 3D pins |
