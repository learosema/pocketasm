// menubar.js - a classic menu bar (desktop): File, Edit, View, Run, Help.
// menus: [{ label, items: () => [{ label, kbd?, action, disabled? } | '-'] }]. Items are built when a menu opens, so
// they can depend on the app's state. Keys: Enter/Space/ArrowDown open a menu, arrows move, Esc closes.

export function menuBar(nav, menus) {
  let open = null; // { button, pop }

  function close(focusButton = false) {
    if (!open) return;
    open.pop.remove();
    open.button.setAttribute('aria-expanded', 'false');
    if (focusButton) open.button.focus();
    open = null;
  }

  function show(i, focusFirst = false) {
    close();
    const m = menus[i], button = nav.children[i];
    const pop = document.createElement('div');
    pop.className = 'menu-drop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', m.label);
    for (const it of m.items()) {
      if (it === '-') { const hr = document.createElement('hr'); pop.append(hr); continue; }
      const b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'menuitem');
      const l = document.createElement('span'); l.textContent = it.label;
      b.append(l);
      if (it.kbd) { const k = document.createElement('kbd'); k.textContent = it.kbd; b.append(k); }
      b.disabled = !!it.disabled;
      b.addEventListener('click', () => { close(); it.action(); });
      pop.append(b);
    }
    const r = button.getBoundingClientRect();
    pop.style.left = `${r.left}px`;
    pop.style.top = `${r.bottom + 2}px`;
    document.body.append(pop);
    button.setAttribute('aria-expanded', 'true');
    open = { button, pop, index: i };
    if (focusFirst) pop.querySelector('button:not(:disabled)')?.focus();
  }

  menus.forEach((m, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.label;
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    b.addEventListener('click', () => (open?.index === i ? close() : show(i)));
    b.addEventListener('pointerenter', () => { if (open && open.index !== i) show(i); }); // move along the bar
    b.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); show(i, true); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        nav.children[(i + (e.key === 'ArrowRight' ? 1 : menus.length - 1)) % menus.length].focus();
      }
    });
    nav.append(b);
  });

  document.addEventListener('pointerdown', (e) => {
    if (open && !open.pop.contains(e.target) && !nav.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e) => {
    if (!open) return;
    const items = [...open.pop.querySelectorAll('button:not(:disabled)')];
    const at = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); close(true); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = items.length;
      items[at < 0 ? 0 : (at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n]?.focus();
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && at >= 0) {
      e.preventDefault();
      show((open.index + (e.key === 'ArrowRight' ? 1 : menus.length - 1)) % menus.length, true);
    }
  }, true);
  addEventListener('resize', () => close());
  return { close };
}
