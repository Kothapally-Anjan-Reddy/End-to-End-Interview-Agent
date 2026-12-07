/**
 * Optional Runtime Backend URL Override for Split Static Deployments.
 * Leave empty ("") when served directly by FastAPI (localhost:3000 or single-origin).
 * When hosting static frontend separately on Cloudflare Pages, set this to your Render API URL:
 *   window.PORTAL_API_BASE = "https://your-backend-service.onrender.com";
 */
if (!window.PORTAL_API_BASE && typeof window !== "undefined") {
  const splitDevPorts = new Set(["5173", "4173", "5500", "8080"]);
  if (splitDevPorts.has(String(window.location?.port || ""))) {
    window.PORTAL_API_BASE = `http://${window.location.hostname || "localhost"}:3000`;
  }
}
window.PORTAL_API_BASE = window.PORTAL_API_BASE || "";
