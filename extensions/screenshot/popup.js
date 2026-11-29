const buttons = [...document.querySelectorAll('button[data-mode]')];
const status = document.querySelector('#status');
const shortcutLabel = document.querySelector('#copy-shortcut');
chrome.commands.getAll().then((commands) => {
  const shortcut = commands.find((command) => command.name === 'region-copy')?.shortcut;
  if (!shortcut) return;
  shortcutLabel.textContent = shortcut;
  shortcutLabel.hidden = false;
}).catch(() => {});

for (const button of buttons) {
  button.addEventListener('click', async () => {
    buttons.forEach((item) => { item.disabled = true; });
    status.hidden = false;
    status.className = '';
    status.textContent = button.dataset.mode.startsWith('region') ? 'Opening selection…' : 'Capturing…';
    try {
      const response = await chrome.runtime.sendMessage({ mode: button.dataset.mode });
      if (!response?.ok) throw new Error(response?.message || 'Screenshot failed. Try again.');
      window.close();
    } catch (error) {
      status.className = 'error';
      status.textContent = error.message;
      buttons.forEach((item) => { item.disabled = false; });
    }
  });
}
