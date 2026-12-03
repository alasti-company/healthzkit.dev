(() => {
  if (window.location.hostname !== "healthzkit.dev") return;

  const script = document.createElement("script");
  script.src = "https://assets.onedollarstats.com/stonks.js";
  script.async = true;
  script.dataset.autocollect = "false";

  let sendView;
  let lastPath;
  const pendingPaths = [];

  function trackPageView() {
    const path = window.location.pathname;
    if (path === lastPath) return;
    lastPath = path;

    if (sendView) sendView(path);
    else pendingPaths.push(path);
  }

  script.addEventListener("load", () => {
    sendView = (path) => window.stonks.view(path);
    pendingPaths.splice(0).forEach(sendView);
  });
  script.addEventListener("error", () => {
    window.removeEventListener("mintlify:navigate", trackPageView);
    pendingPaths.length = 0;
  });

  trackPageView();
  window.addEventListener("mintlify:navigate", trackPageView);
  document.head.appendChild(script);
})();
