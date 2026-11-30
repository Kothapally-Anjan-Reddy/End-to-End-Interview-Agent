/**
 * Optional Runtime Backend URL Override for Split Static Deployments.
 * Leave empty ("") when served directly by FastAPI (localhost:3000 or single-origin).
 * When hosting static frontend separately on Cloudflare Pages, set this to your Render API URL:
 *   window.PORTAL_API_BASE = "https://your-backend-service.onrender.com";
 */
window.PORTAL_API_BASE = window.PORTAL_API_BASE || "";
