// Спільне вікно підтвердження замість системного confirm(). Стилі: .ask у ui.css.
const projectAsks = new Set();

export function closeProjectAsks() {
  for (const dialog of [...projectAsks]) {
    if (dialog.open) dialog.close('cancel');
  }
}

export function ask(message, { ok = 'Підтвердити', cancel = 'Скасувати', danger = false, scoped = true } = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'ask';
    if (scoped) projectAsks.add(dialog);
    const form = document.createElement('form');
    form.method = 'dialog';
    const text = document.createElement('p');
    text.textContent = message;
    const button = (label, value, kind) => {
      const node = document.createElement('button');
      node.type = 'submit';
      node.value = value;
      node.className = kind;
      node.textContent = label;
      return node;
    };
    const no = button(cancel, 'cancel', 'ghost');
    const yes = button(ok, 'ok', danger ? 'danger' : 'primary');
    const row = document.createElement('div');
    row.className = 'ask-actions';
    row.append(no, yes);
    form.append(text, row);
    dialog.append(form);
    dialog.addEventListener('close', () => {
      projectAsks.delete(dialog);
      dialog.remove();
      resolve(dialog.returnValue === 'ok');
    });
    document.body.append(dialog);
    dialog.showModal();
    (danger ? no : yes).focus(); // небезпечну дію не можна підтвердити випадковим Enter
  });
}
