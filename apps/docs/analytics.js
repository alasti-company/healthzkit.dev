(() => {
  if (window.location.hostname !== "healthzkit.dev") return;

  const script = document.createElement("script");
  script.src = "https://assets.onedollarstats.com/stonks.js";
  script.async = true;
  script.dataset.autocollect = "false";

  script.addEventListener("load", () => {
    let lastPath;

    function trackPageView() {
      const path = window.location.pathname;
      if (path === lastPath) return;
      lastPath = path;
      window.stonks.view(path);
    }

    trackPageView();
    window.addEventListener("mintlify:navigate", trackPageView);
  });

  document.head.appendChild(script);
})();
