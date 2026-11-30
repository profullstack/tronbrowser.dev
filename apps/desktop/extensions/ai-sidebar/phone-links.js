// tel: and sms: links. Chromium hands them to the OS, which on most desktops
// has no dialer, so a click does nothing or asks to open xdg-open. Send them to
// smshub.dev/handle instead: it texts from the user's smshub number, or offers
// the phone. Same click rules as w3bs-links.js (middle / modifier = new tab).
//
// Left alone: links marked data-tron-native (smshub's own "use this device"
// button, so the handler page can still give the link to the OS) and every link
// on smshub.dev itself. On smshub.dev the root gets data-tron-phone-links so the
// page hides its "make smshub your handler" button.
(() => {
  const HANDLER = 'https://smshub.dev/handle?uri=';
  const HANDLER_HOSTS = /(^|\.)smshub\.dev$/i;
  const PHONE = /^\s*(tel|sms|smsto|callto):/i;

  /** The smshub handler URL for a link's href, or null to leave the click alone. */
  const phoneHandlerUrl = (href, host) => {
    if (!href || !PHONE.test(href) || HANDLER_HOSTS.test(host || '')) return null;
    return HANDLER + encodeURIComponent(href.trim());
  };
  globalThis.__tronPhoneHandlerUrl = phoneHandlerUrl;

  if (HANDLER_HOSTS.test(location.hostname)) {
    document.documentElement.dataset.tronPhoneLinks = 'smshub';
    return;
  }

  const phoneLink = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const node of path) {
      if (node instanceof HTMLAnchorElement || node instanceof SVGAElement) {
        if (node.hasAttribute('data-tron-native')) return null;
        const href = node instanceof SVGAElement ? node.href.baseVal : node.getAttribute('href');
        return phoneHandlerUrl(href, location.hostname);
      }
    }
    return null;
  };

  const open = (event) => {
    if (event.defaultPrevented || (event.type === 'auxclick' && event.button !== 1)) return;
    const url = phoneLink(event);
    if (!url) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'auxclick' || event.ctrlKey || event.metaKey || event.shiftKey) {
      window.open(url, '_blank', 'noopener');
    } else {
      // A frame cannot always navigate its top; open the handler where the user is looking.
      try {
        window.top.location.assign(url);
      } catch {
        window.open(url, '_blank', 'noopener');
      }
    }
  };

  document.addEventListener('click', open, true);
  document.addEventListener('auxclick', open, true);
})();
