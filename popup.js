// DOM Elements
const promptInput = document.getElementById('promptInput');
const delayInput = document.getElementById('delayInput');
const startBtn = document.getElementById('startBtn');
const resumeBtn = document.getElementById('resumeBtn');
const stopBtn = document.getElementById('stopBtn');
const clearBtn = document.getElementById('clearBtn');
const refreshBtn = document.getElementById('refreshBtn');
const closeBtn = document.getElementById('closeBtn');
const generatorSelect = document.getElementById('generatorSelect');
const goToGeneratorBtn = document.getElementById('goToGeneratorBtn');
const downloadZipBtn = document.getElementById('downloadZipBtn');
const donateBtn = document.getElementById('donateBtn');
const buyCodeBtn = document.getElementById('buyCodeBtn');
const statusIndicator = document.getElementById('statusIndicator');
const generatedCount = document.getElementById('generatedCount');
const remainingCount = document.getElementById('remainingCount');
const queueList = document.getElementById('queueList');
const imageModal = document.getElementById('imageModal');
const donateModal = document.getElementById('donateModal');
const modalImage = document.getElementById('modalImage');
const modalThumbs = document.getElementById('modalThumbs');

// Helper to update status (now uses indicator dot only)
function setStatus(text, state = 'ready') {
  if (statusIndicator) {
    statusIndicator.classList.remove('working', 'error');
    if (state === 'working') statusIndicator.classList.add('working');
    if (state === 'error') statusIndicator.classList.add('error');
  }
}

const WHISK_BASE_URL = 'https://labs.google/fx/tools/whisk';
const WHISK_PROJECT_URL = 'https://labs.google/fx/tools/whisk/project';
const FLOW_PROJECT_URL_PREFIX = 'https://labs.google/fx/tools/flow/project/';
const DEFAULT_FLOW_PROJECT_ID = '8b51afcd-284c-40e5-a7c6-91f384f77831';

const METAAI_MEDIA_URL = 'https://www.meta.ai/media';

const GROK_URL = 'https://grok.com/imagine';

const DIGEN_IMAGE_URL = 'https://digen.ai/image';
const DIGEN_SORA_URL = 'https://digen.ai/sora';
const DIGEN_VEO_URL = 'https://digen.ai/veo';
const GENTUBE_CREATE_URL = 'https://www.gentube.app/create';

function isWhiskUrl(url) {
  return !!url && url.startsWith(WHISK_BASE_URL);
}

function isFlowUrl(url) {
  return !!url && url.includes('/fx/tools/flow/project/');
}

function isMetaAIUrl(url) {
  return !!url && url.includes('meta.ai') && url.includes('/media');
}

function isGrokUrl(url) {
  return !!url && url.includes('grok.com') && url.includes('/imagine');
}

function isDigenUrl(url) {
  return !!url && url.includes('digen.ai');
}

function isGentubeUrl(url) {
  return !!url && url.includes('gentube.app') && url.includes('/create');
}

function isSupportedUrl(url) {
  return isWhiskUrl(url) || isFlowUrl(url) || isMetaAIUrl(url) || isGrokUrl(url) || isDigenUrl(url) || isGentubeUrl(url);
}

function extractFlowProjectId(url) {
  if (!url) return null;
  const match = url.match(/\/fx\/tools\/flow\/project\/([a-f0-9-]+)/i);
  return match?.[1] || null;
}

async function getMappedFlowProjectUrl() {
  const data = await ext.storage.local.get(['flowProjectId']);
  const projectId = data.flowProjectId || DEFAULT_FLOW_PROJECT_ID;
  return `${FLOW_PROJECT_URL_PREFIX}${projectId}`;
}

async function syncFlowProjectIdFromActiveTab() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  const projectId = extractFlowProjectId(tab?.url || '');
  if (projectId) {
    await ext.storage.local.set({ flowProjectId: projectId });
  }
}

async function getActiveTabId() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

async function assertSupportedPageOrThrow() {
  const tabId = await getActiveTabId();
  if (!tabId) throw new Error('No active tab');

  // Works across browsers without needing the `tabs` permission.
  const res = await ext.tabs.sendMessage(tabId, { action: 'checkPage' });
  if (!res || !res.isSupportedPage) throw new Error('Unsupported page');

  return { tabId, provider: res.provider };
}

async function navigateTo(url) {
  const tabId = await getActiveTabId();
  if (!tabId) {
    await ext.tabs.create({ url });
    return;
  }
  try {
    await ext.tabs.update(tabId, { url });
  } catch {
    // Some browsers restrict tabs.update without extra permissions.
    await ext.tabs.create({ url });
  }
}

let editingItemId = null;
let imagesByItemId = new Map();
let modalItemId = null;

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
  setupCustomDropdown();
  await loadState();
  updateUI();
});

function setupCustomDropdown() {
  const customSelect = document.getElementById('customSelect');
  if (!customSelect) return;

  const trigger = customSelect.querySelector('.select-trigger');
  const options = customSelect.querySelectorAll('.option');

  // Toggle dropdown
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    customSelect.classList.toggle('open');
  });

  // Handle option selection
  options.forEach(option => {
    option.addEventListener('click', (e) => {
      e.stopPropagation();
      const value = option.getAttribute('data-value');
      const text = option.querySelector('span:last-child').textContent;
      const iconClone = option.querySelector('.platform-icon').cloneNode(true);

      // Update trigger
      const triggerIcon = trigger.querySelector('.platform-icon');
      const triggerText = trigger.querySelector('span:last-child');

      if (triggerIcon) triggerIcon.replaceWith(iconClone);
      if (triggerText) triggerText.textContent = text;

      // Update hidden select
      if (generatorSelect) {
        generatorSelect.value = value;
        generatorSelect.dispatchEvent(new Event('change'));
      }

      // Close dropdown
      customSelect.classList.remove('open');
    });
  });

  // Close when clicking outside
  document.addEventListener('click', (e) => {
    if (!customSelect.contains(e.target)) {
      customSelect.classList.remove('open');
    }
  });
}

// Check if we have a resumable session (queue with some completed and some pending/error items)
function hasResumableSession(queue) {
  if (!queue || queue.length === 0) return false;
  const completed = queue.filter(item => item.status === 'completed').length;
  const pending = queue.filter(item => item.status === 'pending' || item.status === 'error' || item.status === 'processing').length;
  // Resumable if we have at least one completed AND at least one pending/error
  return completed > 0 && pending > 0;
}

// Update resume button visibility
function updateResumeButton(queue) {
  if (!resumeBtn) return;
  if (hasResumableSession(queue)) {
    const pending = queue.filter(item => item.status === 'pending' || item.status === 'error' || item.status === 'processing').length;
    const completed = queue.filter(item => item.status === 'completed').length;
    resumeBtn.style.display = '';
    resumeBtn.innerHTML = `<span class="btn-icon">▶</span> Resume (${pending} left, ${completed} done)`;
  } else {
    resumeBtn.style.display = 'none';
  }
}

// Load saved state
async function loadState() {
  const data = await ext.storage.local.get([
    'prompts',
    'delay',
    'isRunning',
    'currentIndex',
    'queue',
    'generatedImages'
  ]);

  if (data.prompts) {
    promptInput.value = data.prompts.join('\n');
  }
  if (data.delay) {
    delayInput.value = data.delay;
  }

  if (data.queue) {
    await rebuildImagesIndex(data.generatedImages || []);
    renderQueue(data.queue);
  }

  if (!data.queue || data.queue.length === 0) {
    await rebuildImagesIndex(data.generatedImages || []);
    renderQueue([]);
  }

  // Update stats
  if (data.queue) {
    const completed = data.queue.filter(item => item.status === 'completed').length;
    const remaining = data.queue.filter(item => item.status === 'pending').length;
    generatedCount.textContent = completed;
    remainingCount.textContent = remaining;

    // Enable/disable download button
    downloadZipBtn.disabled = completed === 0;
  }

  // Update resume button visibility
  updateResumeButton(data.queue || []);

  // Update running state
  if (data.isRunning) {
    setRunningState(true);
  }
}

function escapeHtml(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Toggle video fullscreen (works in extension context)
function toggleVideoFullscreen(videoElement) {
  if (!videoElement) return;

  // Check if already in fullscreen
  const isFullscreen = document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement;

  if (isFullscreen) {
    // Exit fullscreen
    if (document.exitFullscreen) {
      document.exitFullscreen();
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    } else if (document.mozCancelFullScreen) {
      document.mozCancelFullScreen();
    } else if (document.msExitFullscreen) {
      document.msExitFullscreen();
    }
  } else {
    // Enter fullscreen - try video element first, then its container
    const requestFullscreen = videoElement.requestFullscreen ||
      videoElement.webkitRequestFullscreen ||
      videoElement.webkitEnterFullscreen ||
      videoElement.mozRequestFullScreen ||
      videoElement.msRequestFullscreen;

    if (requestFullscreen) {
      requestFullscreen.call(videoElement).catch(err => {
        console.log('Fullscreen request failed on video, trying container:', err);
        // Try the modal card instead
        const modalCard = videoElement.closest('.modal-card');
        if (modalCard) {
          const containerFullscreen = modalCard.requestFullscreen ||
            modalCard.webkitRequestFullscreen ||
            modalCard.mozRequestFullScreen;
          if (containerFullscreen) {
            containerFullscreen.call(modalCard).catch(e => {
              console.log('Container fullscreen also failed:', e);
              // Final fallback: open video in new tab
              if (videoElement.src) {
                window.open(videoElement.src, '_blank');
              }
            });
          }
        }
      });
    } else {
      // Fallback for older browsers or restricted contexts
      console.log('Fullscreen API not available, opening in new tab');
      if (videoElement.src) {
        window.open(videoElement.src, '_blank');
      }
    }
  }
}

// Convert blob to data URL
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Rebuild images index from IndexedDB (async)
async function rebuildImagesIndex(generatedImages) {
  imagesByItemId = new Map();

  // Load actual image data from IndexedDB
  if (globalThis.bulkygenImageStore) {
    try {
      const allImages = await globalThis.bulkygenImageStore.getAllImages();
      for (const img of allImages) {
        const itemId = img.itemId;
        if (!itemId) continue;

        // Convert blob to data URL for display
        let dataUrl = null;
        if (img.blob) {
          try {
            dataUrl = await blobToDataUrl(img.blob);
          } catch (e) {
            console.warn('Failed to convert blob to data URL:', e);
          }
        }

        const record = {
          ...img,
          data: dataUrl // Add the data URL for thumbnail display
        };

        if (!imagesByItemId.has(itemId)) imagesByItemId.set(itemId, []);
        imagesByItemId.get(itemId).push(record);
      }

      // Sort by timestamp (newest first)
      for (const [k, arr] of imagesByItemId.entries()) {
        arr.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        imagesByItemId.set(k, arr);
      }
    } catch (e) {
      console.error('Failed to load images from IndexedDB:', e);
    }
  }
}

function getImagesForItem(itemId) {
  return imagesByItemId.get(itemId) || [];
}

function openImageModal(itemId, selectedDataUrl) {
  if (!imageModal || !modalImage || !modalThumbs) return;
  modalItemId = itemId;
  const imgs = getImagesForItem(itemId);
  const firstRecord = imgs.find(im => im.data === selectedDataUrl) || imgs[0];
  const first = selectedDataUrl || firstRecord?.data;
  if (!first) return;

  // Check if main content is a video
  const isVideo = first.startsWith('data:video/') || firstRecord?.meta?.src?.includes('.mp4');

  // Get or create video element for modal
  let modalVideo = imageModal.querySelector('#modalVideo');

  if (isVideo) {
    // Hide image, show video
    modalImage.style.display = 'none';
    if (!modalVideo) {
      modalVideo = document.createElement('video');
      modalVideo.id = 'modalVideo';
      modalVideo.controls = true;
      modalVideo.autoplay = true;
      modalVideo.loop = true;
      modalVideo.playsInline = true;
      modalVideo.style.maxWidth = '100%';
      modalVideo.style.maxHeight = '70vh';
      modalVideo.style.borderRadius = '8px';
      modalVideo.style.cursor = 'pointer';

      // Add double-click to toggle fullscreen
      modalVideo.addEventListener('dblclick', () => {
        toggleVideoFullscreen(modalVideo);
      });

      modalImage.parentElement.insertBefore(modalVideo, modalImage);

      // Create custom fullscreen button
      let fullscreenBtn = imageModal.querySelector('#modalFullscreenBtn');
      if (!fullscreenBtn) {
        fullscreenBtn = document.createElement('button');
        fullscreenBtn.id = 'modalFullscreenBtn';
        fullscreenBtn.className = 'modal-fullscreen-btn';
        fullscreenBtn.innerHTML = '⛶';
        fullscreenBtn.title = 'Fullscreen (double-click video)';
        fullscreenBtn.addEventListener('click', () => {
          const video = imageModal.querySelector('#modalVideo');
          if (video) toggleVideoFullscreen(video);
        });
        modalVideo.parentElement.appendChild(fullscreenBtn);
      }
    }
    modalVideo.src = first;
    modalVideo.style.display = '';

    // Show fullscreen button for videos
    const fullscreenBtn = imageModal.querySelector('#modalFullscreenBtn');
    if (fullscreenBtn) fullscreenBtn.style.display = '';
  } else {
    // Hide video, show image
    if (modalVideo) modalVideo.style.display = 'none';
    modalImage.style.display = '';
    modalImage.src = first;

    // Hide fullscreen button for images
    const fullscreenBtn = imageModal.querySelector('#modalFullscreenBtn');
    if (fullscreenBtn) fullscreenBtn.style.display = 'none';
  }

  // Build thumbnails (supporting both images and videos)
  modalThumbs.innerHTML = imgs.map(im => {
    const url = im.data;
    const isVid = url && (url.startsWith('data:video/') || im.meta?.src?.includes('.mp4'));
    if (isVid) {
      return `<video class="modal-thumb" src="${url}" data-url="${url}" muted preload="metadata"></video>`;
    }
    return `<img class="modal-thumb" src="${url}" data-url="${url}" alt="thumb" />`;
  }).join('');

  imageModal.style.display = '';
  imageModal.setAttribute('aria-hidden', 'false');
}

function closeImageModal() {
  if (!imageModal) return;

  // Pause any playing video
  const modalVideo = imageModal.querySelector('#modalVideo');
  if (modalVideo) {
    modalVideo.pause();
    modalVideo.src = '';
  }

  imageModal.style.display = 'none';
  imageModal.setAttribute('aria-hidden', 'true');
  modalItemId = null;
}

// Save state
async function saveState() {
  const prompts = promptInput.value.split('\n').filter(p => p.trim());
  await ext.storage.local.set({
    prompts,
    delay: parseInt(delayInput.value) || 2
  });
}

// Start generation
startBtn.addEventListener('click', async () => {
  // Immediately show loading state
  startBtn.disabled = true;
  startBtn.innerHTML = '<span class="btn-spinner"></span> Starting...';

  try {
    await saveState();

    const prompts = promptInput.value.split('\n').filter(p => p.trim());

    if (prompts.length === 0) {
      alert('Please enter at least one prompt');
      startBtn.disabled = false;
      startBtn.innerHTML = '<span class="btn-icon">▶</span> Start Generation';
      return;
    }

    // Check if on supported page
    try {
      await assertSupportedPageOrThrow();
    } catch {
      const flowUrl = await getMappedFlowProjectUrl();
      alert(
        '❌ Please navigate to a supported generator page first!\n\n' +
        'Whisk:\n' + WHISK_PROJECT_URL + '\n\n' +
        'Flow:\n' + flowUrl + '\n\n' +
        'Meta AI:\n' + METAAI_MEDIA_URL + '\n\n' +
        'Grok:\n' + GROK_URL + '\n\n' +
        'DIGEN AI (Image):\n' + DIGEN_IMAGE_URL + '\n\n' +
        'Gentube:\n' + GENTUBE_CREATE_URL
      );
      startBtn.disabled = false;
      startBtn.innerHTML = '<span class="btn-icon">▶</span> Start Generation';
      return;
    }

    // Create queue
    const queue = prompts.map((prompt, index) => ({
      id: Date.now() + index,
      prompt,
      status: 'pending'
    }));

    await ext.storage.local.set({
      queue,
      currentIndex: 0,
      isRunning: true,
      delay: parseInt(delayInput.value) || 2
    });

    setRunningState(true);
    renderQueue(queue);

    // Send message to background to start
    ext.runtime.sendMessage({ action: 'startGeneration' }).catch(() => {
      // Ignore - background will handle it
    });
  } catch (err) {
    console.error('Start Error:', err);
    alert('Failed to start: ' + err.message);
    setRunningState(false);
    startBtn.innerHTML = '<span class="btn-icon">▶</span> Start Generation';
  }
});

// Resume generation - continue from where we left off without losing completed items
if (resumeBtn) {
  resumeBtn.addEventListener('click', async () => {
    // Immediately show loading state
    resumeBtn.disabled = true;
    resumeBtn.innerHTML = '<span class="btn-spinner"></span> Resuming...';

    try {
      // Check if on supported page
      try {
        await assertSupportedPageOrThrow();
      } catch {
        const flowUrl = await getMappedFlowProjectUrl();
        alert(
          '❌ Please navigate to a supported generator page first!\n\n' +
          'Whisk:\n' + WHISK_PROJECT_URL + '\n\n' +
          'Flow:\n' + flowUrl + '\n\n' +
          'Meta AI:\n' + METAAI_MEDIA_URL + '\n\n' +
          'Grok:\n' + GROK_URL + '\n\n' +
          'DIGEN AI (Image):\n' + DIGEN_IMAGE_URL + '\n\n' +
          'Gentube:\n' + GENTUBE_CREATE_URL
        );
        updateResumeButton((await ext.storage.local.get(['queue'])).queue || []);
        return;
      }

      // Get existing queue
      const data = await ext.storage.local.get(['queue', 'delay']);
      const queue = data.queue || [];

      if (!hasResumableSession(queue)) {
        alert('No resumable session found. Please use Start Generation instead.');
        updateResumeButton(queue);
        return;
      }

      // Reset any 'processing' or 'error' items back to 'pending' so they get retried
      let modified = false;
      for (const item of queue) {
        if (item.status === 'processing' || item.status === 'error') {
          item.status = 'pending';
          modified = true;
        }
      }

      if (modified) {
        await ext.storage.local.set({ queue });
      }

      await ext.storage.local.set({
        currentIndex: 0,
        isRunning: true,
        delay: parseInt(delayInput.value) || 2
      });

      setRunningState(true);
      renderQueue(queue);
      updateResumeButton(queue);

      // Send message to background to start (it will skip completed items)
      ext.runtime.sendMessage({ action: 'startGeneration' }).catch(() => {
        // Ignore - background will handle it
      });
    } catch (err) {
      console.error('Resume Error:', err);
      alert('Failed to resume: ' + err.message);
      setRunningState(false);
      const data = await ext.storage.local.get(['queue']);
      updateResumeButton(data.queue || []);
    }
  });
}

// Stop generation - instant cancel
stopBtn.addEventListener('click', () => {
  // Immediately update UI - don't wait for anything
  setRunningState(false);
  setStatus('Stopped', 'ready');

  // Send stop signal (fire and forget - don't await)
  ext.storage.local.set({ isRunning: false }).catch(() => { });
  ext.runtime.sendMessage({ action: 'stopGeneration' }).catch(() => { });

  // Update resume button after stopping
  ext.storage.local.get(['queue']).then(data => {
    updateResumeButton(data.queue || []);
  }).catch(() => { });
});

// Clear all data
clearBtn.addEventListener('click', async () => {
  if (!confirm('Clear all history (queue + generated images) but keep your prompts?')) return;

  const saved = await ext.storage.local.get(['prompts', 'delay']);

  // Clear storage
  await ext.storage.local.clear();

  // Clear IndexedDB images
  try {
    await ext.runtime.sendMessage({ action: 'clearAllImages' });
    if (globalThis.bulkygenImageStore) {
      // Double check direct clear if possible, though background should handle it
    }
  } catch (e) {
    console.error('Failed to clear images from DB:', e);
  }

  // Restore prompts/delay
  await ext.storage.local.set({
    prompts: saved.prompts || (promptInput.value.split('\n').filter(p => p.trim())),
    delay: saved.delay || (parseInt(delayInput.value) || 2)
  });

  imagesByItemId = new Map();
  editingItemId = null;
  generatedCount.textContent = '0';
  remainingCount.textContent = '0';
  renderQueue([]);
  updateResumeButton([]);

  downloadZipBtn.disabled = true;
  setRunningState(false);
});

// Refresh button - clear ALL data permanently (prompts, history, images, videos)
refreshBtn.addEventListener('click', async () => {
  if (!confirm('⚠️ This will permanently delete ALL data including prompts, queue history, images, and videos. This cannot be undone. Continue?')) return;

  // Clear all storage
  await ext.storage.local.clear();

  // Clear IndexedDB images
  try {
    await ext.runtime.sendMessage({ action: 'clearAllImages' });
  } catch (e) {
    console.error('Failed to clear images from DB:', e);
  }

  // Reset UI completely
  promptInput.value = '';
  delayInput.value = '2';
  imagesByItemId = new Map();
  editingItemId = null;
  generatedCount.textContent = '0';
  remainingCount.textContent = '0';
  renderQueue([]);
  updateResumeButton([]);

  downloadZipBtn.disabled = true;
  setRunningState(false);

  setStatus('Cleared', 'ready');
});

// Close button - collapse the side panel
closeBtn.addEventListener('click', () => {
  try {
    // If running inside the injected sidebar iframe, ask the parent page to hide it.
    if (window.top && window.top !== window) {
      window.parent.postMessage({ type: 'BULKYGEN_CLOSE_PANEL' }, '*');
      return;
    }
  } catch {
    // ignore
  }
  window.close();
});

// Generator navigation
if (goToGeneratorBtn && generatorSelect) {
  goToGeneratorBtn.addEventListener('click', async () => {
    const selected = generatorSelect.value;
    let url;

    switch (selected) {
      case 'whisk':
        url = WHISK_PROJECT_URL;
        break;
      case 'flow':
        await syncFlowProjectIdFromActiveTab();
        url = await getMappedFlowProjectUrl();
        break;
      case 'metaai':
        url = METAAI_MEDIA_URL;
        break;
      case 'grok':
        url = GROK_URL;
        break;
      case 'digen':
        url = DIGEN_IMAGE_URL;
        break;
      case 'gentube':
        url = GENTUBE_CREATE_URL;
        break;
      default:
        url = WHISK_PROJECT_URL;
    }

    await navigateTo(url);
  });
}

// Download All in ZIP button
downloadZipBtn.addEventListener('click', async () => {
  const data = await ext.storage.local.get(['generatedImages', 'queue']);

  if (!data.generatedImages || data.generatedImages.length === 0) {
    alert('No images to download');
    return;
  }

  downloadZipBtn.disabled = true;
  downloadZipBtn.textContent = 'Creating ZIP...';

  try {
    const response = await ext.runtime.sendMessage({
      action: 'downloadZip',
      images: data.generatedImages
    });
    if (response && response.success) {
      // ZIP started successfully
    } else {
      console.error('Failed to create ZIP:', response?.error || 'Unknown error');
      alert('ZIP failed - see console for details');
    }
  } catch (error) {
    console.error('ZIP download error:', error);
    alert('ZIP error - see console for details');
  } finally {
    downloadZipBtn.disabled = false;
    downloadZipBtn.innerHTML = '<span class="btn-icon">📦</span> ZIP';
  }
});

if (imageModal) {
  imageModal.addEventListener('click', (e) => {
    const close = e.target.closest?.('[data-action="close"]');
    if (close) {
      closeImageModal();
      return;
    }

    const thumb = e.target.closest?.('.modal-thumb');
    if (thumb) {
      const url = thumb.getAttribute('data-url');
      if (url) {
        const isVideo = url.startsWith('data:video/') || thumb.tagName === 'VIDEO';
        let modalVideo = imageModal.querySelector('#modalVideo');

        if (isVideo) {
          // Show video, hide image
          if (modalImage) modalImage.style.display = 'none';
          if (!modalVideo) {
            modalVideo = document.createElement('video');
            modalVideo.id = 'modalVideo';
            modalVideo.controls = true;
            modalVideo.autoplay = true;
            modalVideo.loop = true;
            modalVideo.style.maxWidth = '100%';
            modalVideo.style.maxHeight = '70vh';
            modalVideo.style.borderRadius = '8px';
            modalImage.parentElement.insertBefore(modalVideo, modalImage);
          }
          modalVideo.src = url;
          modalVideo.style.display = '';
        } else {
          // Show image, hide video
          if (modalVideo) modalVideo.style.display = 'none';
          if (modalImage) {
            modalImage.style.display = '';
            modalImage.src = url;
          }
        }
      }
    }
  });
}

// Buy Code button - open store link
if (buyCodeBtn) {
  buyCodeBtn.addEventListener('click', () => {
    window.open('https://store.dodopayments.com/binayastore', '_blank');
  });
}

// Donate button - open donate modal
if (donateBtn && donateModal) {
  donateBtn.addEventListener('click', () => {
    donateModal.style.display = '';
    donateModal.setAttribute('aria-hidden', 'false');
  });
}

// Donate modal - close button
if (donateModal) {
  donateModal.addEventListener('click', (e) => {
    const close = e.target.closest?.('[data-action="close-donate"]');
    const backdrop = e.target.classList.contains('modal-backdrop');
    if (close || backdrop) {
      donateModal.style.display = 'none';
      donateModal.setAttribute('aria-hidden', 'true');
    }
  });
}

// Set running state
function setRunningState(isRunning) {
  if (isRunning) {
    startBtn.disabled = true;
    startBtn.innerHTML = '<span class="btn-spinner"></span> Generating...';
    if (resumeBtn) {
      resumeBtn.disabled = true;
      resumeBtn.style.display = 'none';
    }
    stopBtn.disabled = false;
    statusIndicator.classList.add('working');
    setStatus('Generating', 'working');
    promptInput.disabled = true;
    delayInput.disabled = true;
  } else {
    startBtn.disabled = false;
    startBtn.innerHTML = '<span class="btn-icon">▶</span> Start Generation';
    if (resumeBtn) {
      resumeBtn.disabled = false;
      // Resume button visibility will be updated by updateResumeButton()
    }
    stopBtn.disabled = true;
    statusIndicator.classList.remove('working');
    setStatus('Ready', 'ready');
    promptInput.disabled = false;
    delayInput.disabled = false;
  }
}

// Render queue
function renderQueue(queue) {
  // Always update resume button visibility when queue is rendered
  updateResumeButton(queue);

  if (!queue || queue.length === 0) {
    queueList.innerHTML = '<div class="empty-queue">No prompts in queue</div>';
    return;
  }

  queueList.innerHTML = queue.map(item => {
    const statusEmoji = item.status === 'completed' ? '✓' :
      item.status === 'processing' ? '⏳' :
        item.status === 'error' ? '✗' : '○';

    const imgs = getImagesForItem(item.id);
    const latestRecord = imgs[0];
    const latest = latestRecord?.data;
    const count = imgs.length;
    const isEditing = editingItemId === item.id;

    // Check if the latest is a video (data URL starts with data:video/)
    const isVideo = latest && (latest.startsWith('data:video/') || latestRecord?.meta?.src?.includes('.mp4'));

    const promptHtml = isEditing
      ? `<div class="queue-edit-wrap"><textarea class="queue-edit" data-field="editPrompt" rows="2">${escapeHtml(item.prompt)}</textarea></div>`
      : `<span class="queue-text">${escapeHtml(item.prompt)}</span>`;

    let thumbHtml;
    if (latest) {
      if (isVideo) {
        // Use video element for video thumbnails
        thumbHtml = `<button class="queue-thumb-btn" data-action="openImage" title="View video"><video class="queue-thumb" src="${latest}" muted preload="metadata"></video></button>`;
      } else {
        thumbHtml = `<button class="queue-thumb-btn" data-action="openImage" title="View images"><img class="queue-thumb" src="${latest}" alt="thumb" /></button>`;
      }
    } else {
      thumbHtml = `<span class="queue-thumb-count" title="No images yet">0</span>`;
    }

    const countHtml = latest
      ? `<span class="queue-thumb-count" title="${count} image(s)">${count}</span>`
      : '';

    const actionsHtml = isEditing
      ? `
        <div class="queue-actions">
          <button class="mini-btn" data-action="update" title="Update & Regenerate">Update</button>
          <button class="mini-btn" data-action="cancel" title="Cancel">Cancel</button>
        </div>
      `
      : `
        <div class="queue-actions">
          ${thumbHtml}
          ${countHtml}
          <button class="mini-btn" data-action="edit" title="Edit prompt">✎</button>
          <button class="mini-btn" data-action="retry" title="Regenerate">↻</button>
        </div>
      `;

    return `
      <div class="queue-item ${item.status}" data-id="${item.id}">
        ${promptHtml}
        ${actionsHtml}
        <span class="queue-status">${statusEmoji}</span>
      </div>
    `;
  }).join('');
}

// Queue click handling (select/edit/retry)
if (queueList) {
  queueList.addEventListener('click', async (e) => {
    const itemEl = e.target.closest?.('.queue-item');
    if (!itemEl) return;
    const id = Number(itemEl.getAttribute('data-id'));
    if (!id) return;

    const actionBtn = e.target.closest?.('button[data-action]');
    const action = actionBtn?.getAttribute('data-action');

    if (action === 'openImage') {
      const imgs = getImagesForItem(id);
      const latest = imgs[0]?.data;
      if (latest) openImageModal(id, latest);
      return;
    }

    if (action === 'edit') {
      editingItemId = id;
      const data = await ext.storage.local.get(['queue', 'generatedImages']);
      await rebuildImagesIndex(data.generatedImages || []);
      renderQueue(data.queue || []);
      return;
    }

    if (action === 'cancel') {
      editingItemId = null;
      const data = await ext.storage.local.get(['queue', 'generatedImages']);
      await rebuildImagesIndex(data.generatedImages || []);
      renderQueue(data.queue || []);
      return;
    }

    if (action === 'update') {
      const editEl = itemEl.querySelector('textarea[data-field="editPrompt"]');
      const newPrompt = (editEl?.value || '').trim();
      if (!newPrompt) return;

      const data = await ext.storage.local.get(['queue']);
      const queue = data.queue || [];
      const idx = queue.findIndex(q => q.id === id);
      if (idx === -1) return;

      queue[idx].prompt = newPrompt;
      queue[idx].status = 'pending';
      await ext.storage.local.set({ queue });

      editingItemId = null;
      renderQueue(queue);

      setRunningState(true);
      await ext.runtime.sendMessage({ action: 'regenerateItem', itemId: id });
      return;
    }

    if (action === 'retry') {
      const data = await ext.storage.local.get(['queue']);
      const queue = data.queue || [];
      const idx = queue.findIndex(q => q.id === id);
      if (idx === -1) return;

      queue[idx].status = 'pending';
      await ext.storage.local.set({ queue });
      renderQueue(queue);
      setRunningState(true);
      await ext.runtime.sendMessage({ action: 'regenerateItem', itemId: id });
    }
  });
}

// Update UI
function updateUI() {
  // Listen for updates from background
  ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'updateQueue') {
      renderQueue(message.queue);

      // Update stats
      const completed = message.queue.filter(item => item.status === 'completed').length;
      const remaining = message.queue.filter(item => item.status === 'pending').length;
      generatedCount.textContent = completed;
      remainingCount.textContent = remaining;

      // Enable download button if there are completed items
      downloadZipBtn.disabled = completed === 0;
    }

    if (message.action === 'imageSaved') {
      ext.storage.local.get(['generatedImages', 'queue']).then(async data => {
        await rebuildImagesIndex(data.generatedImages || []);
        renderQueue(data.queue || []);
        if (modalItemId) {
          const imgs = getImagesForItem(modalItemId);
          modalThumbs.innerHTML = imgs.map(im => {
            const url = im.data;
            const isVid = url && (url.startsWith('data:video/') || im.meta?.src?.includes('.mp4'));
            if (isVid) {
              return `<video class="modal-thumb" src="${url}" data-url="${url}" muted preload="metadata"></video>`;
            }
            return `<img class="modal-thumb" src="${url}" data-url="${url}" alt="thumb" />`;
          }).join('');
        }
      });
    }

    if (message.action === 'generationComplete') {
      setRunningState(false);
      setStatus('Completed', 'ready');
      // Update resume button state after completion
      ext.storage.local.get(['queue']).then(data => {
        updateResumeButton(data.queue || []);
      }).catch(() => { });
    }

    if (message.action === 'generationError') {
      setRunningState(false);
      statusIndicator.classList.add('error');
      setStatus('Error', 'error');
      alert(message.message || 'An error occurred during generation');
      // Update resume button state after error
      ext.storage.local.get(['queue']).then(data => {
        updateResumeButton(data.queue || []);
      }).catch(() => { });
      setTimeout(() => {
        statusIndicator.classList.remove('error');
        setStatus('Ready', 'ready');
      }, 5000);
    }
  });
}
