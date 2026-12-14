/**
 * LOAD TRACK — Frontend API Configuration
 *
 * When served from the Flask backend (same origin), leave LOADTRACK_API_BASE as ''.
 * When deploying the frontend separately (e.g., Vercel, Netlify, Cloudflare Pages),
 * set LOADTRACK_API_BASE to your deployed Flask backend URL, e.g.:
 *   window.LOADTRACK_API_BASE = 'https://loadtrack-api.onrender.com';
 */
window.LOADTRACK_API_BASE = window.LOADTRACK_API_BASE || '';
