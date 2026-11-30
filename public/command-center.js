// Command center status strip: LIVE badge, Pacific-time clock and (office only) sync
// status, shown at the top of the office dashboard and technician portal.
(function () {
  if (!document.documentElement.classList.contains('cc')) return;

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: '2-digit',
    hour: 'numeric', minute: '2-digit',
  });

  function clockText() {
    const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
    return `${parts.weekday} ${parts.day} ${parts.month} · ${parts.hour}:${parts.minute} ${parts.dayPeriod} PT`.toUpperCase();
  }

  function mount() {
    const host = document.querySelector('main#main') || document.querySelector('.portal-main');
    if (!host || host.querySelector('.cc-strip')) return;
    const strip = document.createElement('div');
    strip.className = 'cc-strip';
    strip.setAttribute('role', 'status');
    strip.innerHTML = `<span class="cc-live">Live</span><span class="cc-sys" id="ccSys"></span><span class="cc-clock" id="ccClock"></span>`;
    host.insertBefore(strip, host.firstChild);
    const tick = () => { document.getElementById('ccClock').textContent = clockText(); };
    tick();
    setInterval(tick, 15000);
    if (document.getElementById('surfaceNav')) loadSys();
  }

  // Office only: bank sync health from the Budget tab's status endpoint.
  async function loadSys() {
    try {
      const res = await fetch('/api/budget/status', { credentials: 'same-origin' });
      if (!res.ok) return;
      const s = await res.json();
      const box = document.getElementById('ccSys');
      if (!box) return;
      if (!s.connections || !s.connections.length) {
        box.innerHTML = '<span class="cc-sys optional">Ops console</span>';
        return;
      }
      const bad = s.connections.filter((c) => c.status !== 'ok').length;
      box.innerHTML = `<i class="${bad ? 'warn' : ''}"></i>Bank sync <b>${bad ? `${bad} need attention` : 'OK'}</b>`;
    } catch (e) { /* strip still shows LIVE + clock */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
  // The office dashboard only shows <main> after login; try again once it appears.
  const obs = new MutationObserver(() => { if (document.querySelector('main#main, .portal-main')) mount(); });
  obs.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => obs.disconnect(), 15000);
})();
