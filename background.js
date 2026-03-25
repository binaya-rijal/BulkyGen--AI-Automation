// Background service worker
importScripts('ext.js');
importScripts('image_store.js');

let isRunning = false;
let currentTabId = null;

// Enable native auto-open for the extension side panel.
try {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
} catch (e) {
  console.warn('setPanelBehavior not supported:', e);
}

// Fallback click behavior if side panel isn't completely natively handled by ActionClick.
// Since openPanelOnActionClick is true, the browser SHOULD handle opening the side panel automatically.
// The listener remains mostly empty here, but if needed, we keep it small to avoid conflicts.
chrome.action.onClicked.addListener(async (tab) => {
  console.log('Action icon clicked. Native sidePanel behavior should handle this.');
});

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'startGeneration') {
    startGeneration();
  } else if (message.action === 'stopGeneration') {
    isRunning = false;
  } else if (message.action === 'fetchImageAsBase64') {
    // Fetch cross-origin image from background (bypasses CORS)
    fetchImageAsBase64(message.imageUrl).then(result => {
      sendResponse(result);
    }).catch(error => {
      sendResponse({ success: false, error: error.message });
    });
    return true; // Keep channel open for async response
  } else if (message.action === 'downloadZip') {
    createAndDownloadZipFromDb().then(result => {
      sendResponse(result);
    }).catch(error => {
      sendResponse({ success: false, error: error.message });
    });
    return true; // Keep channel open for async response
  } else if (message.action === 'regenerateItem') {
    regenerateSingleItem(message.itemId).then(() => {
      sendResponse({ success: true });
    }).catch(error => {
      sendResponse({ success: false, error: error.message });
    });
    return true;
  } else if (message.action === 'saveImage') {
    // Save generated image data for ZIP download
    saveGeneratedImage(message.imageData, message.prompt, message.itemId).then(() => {
      sendResponse({ success: true });
    });
    return true;
  } else if (message.action === 'clearAllImages') {
    clearAllGeneratedImages().then(() => {
      sendResponse({ success: true });
    }).catch(error => {
      sendResponse({ success: false, error: error.message });
    });
    return true;
  }
});

async function startGeneration() {
  isRunning = true;
  await ext.storage.local.set({ isRunning: true });
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab.id;
  let currentProvider = 'unknown';

  // Verify we're on a supported page (works without `tabs` permission)
  try {
    const res = await ext.tabs.sendMessage(currentTabId, { action: 'checkPage' });
    if (!res || !res.isSupportedPage) {
      throw new Error('Unsupported page');
    }
    currentProvider = res.provider || 'unknown';
  } catch {
    notifyPopup('generationError', {
      message: 'Please navigate to a supported page:\n- Whisk: https://labs.google/fx/tools/whisk/project\n- Flow: https://labs.google/fx/tools/flow/project\n- Digen: https://digen.ai/image\n- Gentube: https://www.gentube.app/create\n- Meta AI: https://www.meta.ai/media\n- Grok: https://x.com/i/grok'
    });
    isRunning = false;
    await ext.storage.local.set({ isRunning: false });
    return;
  }

  const data = await ext.storage.local.get(['queue', 'delay']);
  const queue = data.queue || [];
  const delay = (data.delay || 1) * 1000; // Faster default delay (1s)

  if (currentProvider === 'flow') {
    await runFlowConcurrentGeneration(queue);
  } else {

    for (let i = 0; i < queue.length && isRunning; i++) {
      if (queue[i].status === 'completed') continue;

    // Activate the tab to prevent browser throttling
    // Tab activation removed to allow background processing
    // Content script now handles keep-alive via AudioContext hack

    // Update status to processing
    queue[i].status = 'processing';
    await ext.storage.local.set({ queue, currentIndex: i });
    notifyPopup('updateQueue', { queue });

    try {
      // Send message to content script to generate
      const response = await ext.tabs.sendMessage(currentTabId, {
        action: 'generateImage',
        prompt: queue[i].prompt,
        itemId: queue[i].id
      });

      if (!response || !response.success) {
        throw new Error(response?.error || 'Generation failed');
      }

      // Save image/video data if provided
      // For Meta AI: handle multiple videos
      if (response.multipleVideos && Array.isArray(response.multipleVideos)) {
        console.log(`📹 Saving ${response.multipleVideos.length} Meta AI videos...`);
        for (let videoIdx = 0; videoIdx < response.multipleVideos.length; videoIdx++) {
          const videoData = response.multipleVideos[videoIdx];
          try {
            await saveGeneratedImage(
              videoData.imageData,
              `${queue[i].prompt} (Video ${videoIdx + 1}/${response.multipleVideos.length})`,
              queue[i].id,
              videoData.meta
            );
          } catch (saveError) {
            console.error(`Video ${videoIdx + 1} save error (continuing):`, saveError);
          }
        }
      } else if (response.imageData) {
        // Single image/video for other providers
        try {
          await saveGeneratedImage(response.imageData, queue[i].prompt, queue[i].id, response.meta);
        } catch (saveError) {
          console.error('Image save error (continuing):', saveError);
          notifyPopup('imageSaveError', {
            message: saveError?.message || 'Failed to save image data (continuing)'
          });
        }
      } else if (response.meta?.captureError) {
        // Video was generated but couldn't be captured (e.g., Grok cross-origin)
        console.log('⚠️ Video generated but capture failed:', response.meta.captureError);
        notifyPopup('imageSaveError', {
          message: `Video generated but not saved: ${response.meta.captureError}`
        });
      }

      // Mark as completed immediately (faster)
      queue[i].status = 'completed';
      await ext.storage.local.set({ queue });
      notifyPopup('updateQueue', { queue });

      // For Grok: Navigate to homepage and wait for page to load before next generation
      if (response.needsNavigation && response.navigateTo) {
        console.log('🔄 Grok: Navigating to', response.navigateTo, 'for next generation...');
        
        // Navigate the tab to the homepage
        await ext.tabs.update(currentTabId, { url: response.navigateTo });
        
        // Wait for the page to fully load
        await new Promise(resolve => {
          const checkLoaded = async () => {
            // Wait a bit for navigation to start
            await sleep(1000);
            
            // Keep checking until content script responds
            let attempts = 0;
            const maxAttempts = 30; // 30 seconds max wait
            
            while (attempts < maxAttempts) {
              try {
                const res = await ext.tabs.sendMessage(currentTabId, { action: 'checkPage' });
                if (res && res.isSupportedPage) {
                  console.log('✅ Grok: Page loaded and ready');
                  resolve();
                  return;
                }
              } catch (e) {
                // Content script not ready yet
              }
              await sleep(1000);
              attempts++;
            }
            console.log('⚠️ Grok: Page load timeout, continuing anyway...');
            resolve();
          };
          checkLoaded();
        });
        
        // Extra delay after page load to ensure UI is ready
        await sleep(2000);
      }

      // Wait delay before next generation
      await sleep(delay);

    } catch (error) {
      console.error('Generation error:', error);
      queue[i].status = 'error';
      await ext.storage.local.set({ queue });
      notifyPopup('updateQueue', { queue });

      // If content script not found, stop the whole process
      if (error.message.includes('Could not establish connection')) {
        notifyPopup('generationError', {
          message: 'Content script not loaded. Please refresh the current generator page and try again.'
        });
        isRunning = false;
        break;
      }
      
      // For Grok: Navigate back to homepage and continue with next prompt
      // This handles content moderation, generation failures, timeouts, etc.
      const isGrokError = error.message.includes('CONTENT_MODERATED') || 
                          error.message.includes('Timed out') ||
                          error.message.includes('Generation failed');
      
      if (isGrokError) {
        console.log('🔄 Grok: Error occurred, navigating to homepage for next prompt...');
        notifyPopup('generationError', {
          message: `Prompt ${i + 1} failed: ${error.message.replace('CONTENT_MODERATED: ', '')}. Continuing with next...`
        });
        
        try {
          // Navigate back to homepage
          await ext.tabs.update(currentTabId, { url: 'https://grok.com/imagine/' });
          
          // Wait for page to load
          let attempts = 0;
          while (attempts < 30) {
            await sleep(1000);
            try {
              const res = await ext.tabs.sendMessage(currentTabId, { action: 'checkPage' });
              if (res && res.isSupportedPage) break;
            } catch (e) { /* content script not ready */ }
            attempts++;
          }
          
          // Extra delay for UI to be ready
          await sleep(2000);
        } catch (navError) {
          console.error('Navigation error:', navError);
        }
        
        // Continue with next prompt (don't break)
        continue;
      }
    }
  }

  // Generation complete
  isRunning = false;
  await ext.storage.local.set({ isRunning: false });
  notifyPopup('generationComplete', {});

  // Show system notification
  if (ext.notifications) {
    ext.notifications.create({
      type: 'basic',
      iconUrl: 'icon.png',
      title: 'BulkyGen Complete',
      message: 'Bulk generation process finished.'
    });
  }
}

async function runFlowConcurrentGeneration(queue) {
  const FLOW_CONCURRENCY = 3;
  const FLOW_WAIT_BETWEEN_BATCH_MS = 25000;
  const FLOW_WAIT_BETWEEN_PROMPTS_MS = 2000; // 2s gap between prompts in same batch

  for (let start = 0; start < queue.length && isRunning; start += FLOW_CONCURRENCY) {
    const batchIndexes = [];
    for (let idx = start; idx < Math.min(start + FLOW_CONCURRENCY, queue.length); idx++) {
      if (queue[idx].status !== 'completed') {
        queue[idx].status = 'processing';
        batchIndexes.push(idx);
      }
    }

    if (batchIndexes.length === 0) continue;

    await ext.storage.local.set({ queue, currentIndex: batchIndexes[0] });
    notifyPopup('updateQueue', { queue });

    // Submit prompts SEQUENTIALLY within each batch so they don't fight
    // over the same textarea. Each prompt gets typed → generate clicked.
    // The *generation* itself runs concurrently on the Flow canvas.
    for (let n = 0; n < batchIndexes.length && isRunning; n++) {
      const idx = batchIndexes[n];
      try {
        const result = await ext.tabs.sendMessage(currentTabId, {
          action: 'flowSubmitPrompt',
          prompt: queue[idx].prompt,
          itemId: queue[idx].id
        });
        if (result?.success) {
          queue[idx].status = 'completed';
        } else {
          queue[idx].status = 'error';
          notifyPopup('generationError', {
            message: `Flow prompt ${idx + 1} failed: ${result?.error || 'Unknown error'}`
          });
        }
      } catch (err) {
        queue[idx].status = 'error';
        notifyPopup('generationError', {
          message: `Flow prompt ${idx + 1} failed: ${err.message}`
        });
      }

      // Short pause between prompts so the UI can register each submission
      if (n < batchIndexes.length - 1) {
        await sleep(FLOW_WAIT_BETWEEN_PROMPTS_MS);
      }
    }

    await ext.storage.local.set({ queue });
    notifyPopup('updateQueue', { queue });

    const hasMorePending = queue.slice(start + FLOW_CONCURRENCY).some(item => item.status !== 'completed');
    if (hasMorePending && isRunning) {
      await sleep(FLOW_WAIT_BETWEEN_BATCH_MS);
    }
  }
}

async function regenerateSingleItem(itemId) {
  if (!itemId) return;
  if (isRunning) {
    throw new Error('Generation is already running');
  }

  isRunning = true;
  await ext.storage.local.set({ isRunning: true });

  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab.id;
  let currentProvider = 'unknown';

  try {
    const res = await ext.tabs.sendMessage(currentTabId, { action: 'checkPage' });
    if (!res || !res.isSupportedPage) throw new Error('Unsupported page');
    currentProvider = res.provider || 'unknown';
  } catch {
    isRunning = false;
    await ext.storage.local.set({ isRunning: false });
    throw new Error('Please navigate to a supported page (Whisk, Flow, Digen, Meta AI, or Grok) before regenerating.');
  }

  const data = await ext.storage.local.get(['queue', 'delay']);
  const queue = data.queue || [];
  const idx = queue.findIndex(q => q.id === itemId);
  if (idx === -1) {
    isRunning = false;
    await ext.storage.local.set({ isRunning: false });
    return;
  }

  // Tab activation removed to support background execution
  // Content script handles keep-alive

  queue[idx].status = 'processing';
  await ext.storage.local.set({ queue, currentIndex: idx });
  notifyPopup('updateQueue', { queue });

  try {
    const response = await ext.tabs.sendMessage(currentTabId, {
      action: currentProvider === 'flow' ? 'flowSubmitPrompt' : 'generateImage',
      prompt: queue[idx].prompt,
      itemId: queue[idx].id
    });

    if (!response || !response.success) {
      throw new Error(response?.error || 'Generation failed');
    }

    if (currentProvider !== 'flow') {
      // Save image/video data if provided
      // For Meta AI: handle multiple videos
      if (response.multipleVideos && Array.isArray(response.multipleVideos)) {
        console.log(`📹 Saving ${response.multipleVideos.length} Meta AI videos...`);
        for (let videoIdx = 0; videoIdx < response.multipleVideos.length; videoIdx++) {
          const videoData = response.multipleVideos[videoIdx];
          try {
            await saveGeneratedImage(
              videoData.imageData,
              `${queue[idx].prompt} (Video ${videoIdx + 1}/${response.multipleVideos.length})`,
              queue[idx].id,
              videoData.meta
            );
          } catch (saveError) {
            console.error(`Video ${videoIdx + 1} save error (continuing):`, saveError);
          }
        }
      } else if (response.imageData) {
        // Single image/video for other providers
        try {
          await saveGeneratedImage(response.imageData, queue[idx].prompt, queue[idx].id, response.meta);
        } catch (saveError) {
          console.error('Image save error (continuing):', saveError);
          notifyPopup('imageSaveError', {
            message: saveError?.message || 'Failed to save image data (continuing)'
          });
        }
      }
    }

    queue[idx].status = 'completed';
    await ext.storage.local.set({ queue });
    notifyPopup('updateQueue', { queue });
  } catch (error) {
    queue[idx].status = 'error';
    await ext.storage.local.set({ queue });
    notifyPopup('updateQueue', { queue });
    throw error;
  } finally {
    isRunning = false;
    await ext.storage.local.set({ isRunning: false });
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Fetch cross-origin image as base64 (background script can bypass CORS)
async function fetchImageAsBase64(imageUrl) {
  try {
    // Try with credentials first (for authenticated resources like Grok videos)
    let response = await fetch(imageUrl, {
      mode: 'cors',
      credentials: 'include'
    });

    // If 403 with credentials, try without (some CDNs reject credentialed requests)
    if (response.status === 403) {
      console.log('Retrying fetch without credentials...');
      response = await fetch(imageUrl, {
        mode: 'cors',
        credentials: 'omit'
      });
    }

    // If still failing, try with no-cors (opaque response, but might work)
    if (!response.ok && response.status === 403) {
      console.log('Retrying with different headers...');
      response = await fetch(imageUrl, {
        mode: 'no-cors'
      });
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const blob = await response.blob();

    // Check if blob is valid
    if (blob.size < 100) {
      throw new Error('Response too small, likely failed');
    }

    const arrayBuffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    // Convert to base64
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, chunk);
    }
    const base64 = btoa(binary);

    // Determine mime type
    const contentType = response.headers.get('content-type') || 'image/png';
    const mimeType = contentType.split(';')[0].trim();

    return {
      success: true,
      dataUrl: `data:${mimeType};base64,${base64}`
    };
  } catch (error) {
    console.error('Background fetch error:', error);
    return {
      success: false,
      error: error.message
    };
  }
}

function notifyPopup(action, data) {
  ext.runtime.sendMessage({ action, ...data }).catch(() => {
    // Popup might be closed, ignore error
  });
}

// Listen for downloads (if needed for tracking)
ext.downloads?.onChanged?.addListener((delta) => {
  if (delta.state && delta.state.current === 'complete') {
    console.log('Download completed:', delta.id);
  }
});

// Save generated image for later ZIP download
async function saveGeneratedImage(imageData, prompt) {
  const itemId = arguments.length >= 3 ? arguments[2] : null;
  const meta = arguments.length >= 4 ? arguments[3] : undefined;
  const timestamp = Date.now();

  const id = `${timestamp}-${Math.random().toString(16).slice(2)}`;
  const { blob, mime } = dataUrlToBlob(imageData);

  // Log what type of media we're saving
  const mediaType = mime.startsWith('video/') ? 'video' : 'image';
  console.log(`💾 Saving ${mediaType} (${mime}), size: ${blob.size} bytes`);

  // Persist full image bytes in IndexedDB (avoids storage.local quota).
  if (!globalThis.bulkygenImageStore) throw new Error('IndexedDB image store not available');
  await globalThis.bulkygenImageStore.putImage({
    id,
    itemId,
    prompt,
    meta,
    timestamp,
    mime,
    blob
  });

  // Persist only lightweight metadata in storage.local.
  const data = await ext.storage.local.get(['generatedImages']);
  const images = data.generatedImages || [];
  images.push({ id, prompt, itemId, meta, timestamp, mime });
  await ext.storage.local.set({ generatedImages: images });

  notifyPopup('imageSaved', { itemId });
}

function dataUrlToBlob(dataUrl) {
  const str = (dataUrl || '').toString();
  const match = /^data:([^;]+);base64,/.exec(str);
  // Extract MIME type from data URL (e.g., video/mp4, image/png)
  let mime = match && match[1] ? match[1] : 'image/png';
  // Ensure we preserve video MIME types
  if (!mime.includes('/')) {
    mime = 'image/png'; // fallback
  }
  const bytes = dataUrlToBytes(str);
  return { blob: new Blob([bytes], { type: mime }), mime };
}

async function clearAllGeneratedImages() {
  try {
    if (globalThis.bulkygenImageStore) {
      await globalThis.bulkygenImageStore.clearAll();
    }
  } finally {
    await ext.storage.local.set({ generatedImages: [] });
  }
}

// Create and download ZIP file with all generated images
async function createAndDownloadZipFromDb() {
  if (!globalThis.bulkygenImageStore) {
    throw new Error('IndexedDB image store not available');
  }

  const records = await globalThis.bulkygenImageStore.getAllImages();
  if (!records || records.length === 0) throw new Error('No images to download');

  try {
    const providers = new Set(
      records
        .map(r => (r && r.meta && r.meta.provider ? String(r.meta.provider) : ''))
        .filter(Boolean)
    );
    const providerPrefix = providers.size === 1 ? Array.from(providers)[0] : 'bulkgen';

    // Stable order by timestamp.
    records.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    const files = [];
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const pfx = (r && r.meta && r.meta.provider) ? String(r.meta.provider) : providerPrefix;

      // Detect proper file extension from MIME type
      let extName = 'png'; // default
      const mimeStr = r && r.mime ? String(r.mime).toLowerCase() : '';
      if (mimeStr.includes('video/mp4') || mimeStr.includes('mp4')) {
        extName = 'mp4';
      } else if (mimeStr.includes('video/webm') || mimeStr.includes('webm')) {
        extName = 'webm';
      } else if (mimeStr.includes('video/')) {
        // Generic video type, default to mp4
        extName = 'mp4';
      } else if (mimeStr.includes('image/jpeg') || mimeStr.includes('jpeg') || mimeStr.includes('jpg')) {
        extName = 'jpg';
      } else if (mimeStr.includes('image/png') || mimeStr.includes('png')) {
        extName = 'png';
      }

      const filename = `${pfx}-${i + 1}-${sanitizeFilename(r.prompt || 'media')}.${extName}`;
      const ab = await (r.blob ? r.blob.arrayBuffer() : Promise.resolve(new ArrayBuffer(0)));
      const bytes = new Uint8Array(ab);
      files.push({ filename, bytes });
    }

    const zipBytes = createZipStore(files);

    // Download ZIP
    const safeBytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
    const canUseBlobUrl = !!globalThis.URL && typeof globalThis.URL.createObjectURL === 'function';

    let url;
    if (canUseBlobUrl) {
      const zipBlob = new Blob([safeBytes], { type: 'application/zip' });
      url = globalThis.URL.createObjectURL(zipBlob);
    } else {
      // MV3 service workers can lack URL.createObjectURL in some environments.
      // Fallback to a data URL.
      const base64 = bytesToBase64(safeBytes);
      url = `data:application/zip;base64,${base64}`;
    }

    const downloadId = await ext.downloads.download({
      url,
      filename: `${providerPrefix}-bulk-${Date.now()}.zip`,
      saveAs: true
    });

    // Clean up
    if (canUseBlobUrl) {
      setTimeout(() => globalThis.URL.revokeObjectURL(url), 60000);
    }

    return { success: true, downloadId };

  } catch (error) {
    console.error('ZIP creation error:', error);
    throw error;
  }
}

function bytesToBase64(bytes) {
  // Convert Uint8Array -> base64 without blowing the call stack.
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function dataUrlToBytes(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.includes(',')) {
    throw new Error('Invalid image data');
  }
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function createZipStore(files) {
  const encoder = new TextEncoder();
  const fileRecords = [];
  let offset = 0;
  const localParts = [];

  for (const file of files) {
    const nameBytes = encoder.encode(file.filename);
    const dataBytes = file.bytes;
    const crc = crc32(dataBytes);

    // Local file header
    const localHeader = new Uint8Array(30 + nameBytes.length);
    writeU32(localHeader, 0, 0x04034b50);
    writeU16(localHeader, 4, 20); // version needed
    writeU16(localHeader, 6, 0); // flags
    writeU16(localHeader, 8, 0); // compression: store
    writeU16(localHeader, 10, 0); // mod time
    writeU16(localHeader, 12, 0); // mod date
    writeU32(localHeader, 14, crc);
    writeU32(localHeader, 18, dataBytes.length);
    writeU32(localHeader, 22, dataBytes.length);
    writeU16(localHeader, 26, nameBytes.length);
    writeU16(localHeader, 28, 0); // extra length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    fileRecords.push({
      nameBytes,
      crc,
      size: dataBytes.length,
      offset
    });

    offset += localHeader.length + dataBytes.length;
  }

  const centralStart = offset;
  const centralParts = [];
  for (const rec of fileRecords) {
    const centralHeader = new Uint8Array(46 + rec.nameBytes.length);
    writeU32(centralHeader, 0, 0x02014b50);
    writeU16(centralHeader, 4, 20); // version made by
    writeU16(centralHeader, 6, 20); // version needed
    writeU16(centralHeader, 8, 0); // flags
    writeU16(centralHeader, 10, 0); // compression
    writeU16(centralHeader, 12, 0);
    writeU16(centralHeader, 14, 0);
    writeU32(centralHeader, 16, rec.crc);
    writeU32(centralHeader, 20, rec.size);
    writeU32(centralHeader, 24, rec.size);
    writeU16(centralHeader, 28, rec.nameBytes.length);
    writeU16(centralHeader, 30, 0); // extra
    writeU16(centralHeader, 32, 0); // comment
    writeU16(centralHeader, 34, 0); // disk
    writeU16(centralHeader, 36, 0); // int attrs
    writeU32(centralHeader, 38, 0); // ext attrs
    writeU32(centralHeader, 42, rec.offset);
    centralHeader.set(rec.nameBytes, 46);
    centralParts.push(centralHeader);
    offset += centralHeader.length;
  }

  const centralSize = offset - centralStart;

  const end = new Uint8Array(22);
  writeU32(end, 0, 0x06054b50);
  writeU16(end, 4, 0);
  writeU16(end, 6, 0);
  writeU16(end, 8, fileRecords.length);
  writeU16(end, 10, fileRecords.length);
  writeU32(end, 12, centralSize);
  writeU32(end, 16, centralStart);
  writeU16(end, 20, 0);

  return concatBytes([...localParts, ...centralParts, end]);
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function writeU16(buf, offset, value) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(buf, offset, value) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

// Sanitize filename
function sanitizeFilename(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 30);
}
