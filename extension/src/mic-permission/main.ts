const statusEl = document.getElementById('status')!
const btn = document.getElementById('grant')!

btn.addEventListener('click', async () => {
  statusEl.className = ''
  statusEl.textContent = 'Requesting microphone…'
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach((t) => t.stop())
    statusEl.className = 'ok'
    statusEl.textContent =
      'Microphone allowed. You can close this tab and tap the mic on your problem page.'
  } catch (err) {
    statusEl.className = 'err'
    const msg = err instanceof Error ? err.message : String(err)
    statusEl.textContent =
      `Failed: ${msg}. Check chrome://settings/content/microphone and allow this extension.`
  }
})
