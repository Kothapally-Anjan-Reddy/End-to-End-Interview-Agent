/* Apply persisted theme before first paint cleanly without inline CSP scripts. */
(function () {
  try {
    var savedTheme = localStorage.getItem("PORTAL_THEME_V8");
    if (savedTheme === "light" || savedTheme === "dark") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
  } catch (e) {}
})();
