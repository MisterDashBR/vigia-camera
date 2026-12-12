# Vigia

Turns an old phone into a security camera that records 24/7. Viewing is optimized for iPhone and iPad (Safari, installable as a home-screen app). Static site, no build step, no backend: video goes peer-to-peer over WebRTC (PeerJS public signaling/TURN) and recordings stay on the camera phone.

## Camera phone
- Fixed code + 6-digit PIN (localStorage). Reloads restart the camera automatically; a stuck camera triggers an automatic reload (max once per 10 min).
- Continuous recording in 60 s self-contained segments (MediaRecorder, MP4/H.264 when supported so iPhone plays it, WebM fallback) stored in IndexedDB.
- Retention: continuous footage kept N hours, motion segments kept N days, storage cap (auto = free space with margin); oldest non-motion footage is deleted first.
- Motion detection (frame diff with brightness compensation) and sound detection (adaptive baseline), events stored with thumbnails.
- Alerts via ntfy.sh (random topic): motion/sound with photo when armed; power unplugged/restored and low battery always.
- Wake Lock, battery, persistent storage request, device capability checklist.

## Viewer (iPhone / iPad)
- Multiple saved cameras.
- Live: video + ambient sound, front/back switch, flash, push-to-talk (mic only on while talking, so iOS keeps speaker volume), siren, arm/disarm, snapshot to Photos (share sheet), night enhance, picture-in-picture, fullscreen, zoom/brightness when the camera supports it.
- Recordings: 24 h timeline with 24 h / 6 h / 1 h zoom, motion markers, drag to scrub, "go back 5 min…12 h" shortcuts, date/time picker, continuous playback across segments, 1x–8x speed, ±10 s, save clip.
- Events list with thumbnails (tap to jump to the recording), settings, camera health.
- iPad landscape: video beside controls.

Files: `js/camera.js`, `js/viewer.js`, `js/recorder.js`, `js/motion.js`, `js/db.js`, `js/common.js`, `js/main.js`, `sw.js`.

Local dev: `python -m http.server 8791` (camera needs localhost or HTTPS).
