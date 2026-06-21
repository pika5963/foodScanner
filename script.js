import { GoogleGenerativeAI } from "@google/generative-ai";

/**
 * 🍳 NutriLens AR - AI 料理識別 & 栄養素スキャン - script.js
 * 
 * - Gemini API (Google AI SDK) 連携による高度な中国料理識別と位置検出
 * - Canvas上の座標点と破線リーダーライン、動的HTML浮遊カードによる空中表示UI
 * - クリーンで現代的な「NutriLens AR」風ビジュアルデザイン
 * - 送信画像の自動リサイズ（1024px上限）によるAPI通信速度の大幅高速化
 * - 1日30回通信制限（セーフガード）
 */

// ==========================================
// 1. 認証設定 (APIキー方式)
// ==========================================
const API_KEY = "YOUR_API_KEY_HERE";

// ローカルストレージに設定されたAPIキーを優先的に読み込む
let currentApiKey = localStorage.getItem('vision_api_key') || API_KEY;

// ==========================================
// 2. DOM要素の取得
// ==========================================
const videoElement = document.getElementById('camera-stream');
const canvasElement = document.getElementById('capture-canvas');
const overlayCanvas = document.getElementById('overlay-canvas');
const cardOverlayContainer = document.getElementById('card-overlay-container');
const spatialLoadingContainer = document.getElementById('spatial-loading-container');
const debugImagePreview = document.getElementById('debug-image-preview');
const debugFileTrigger = document.getElementById('debug-file-trigger');
const debugFileInput = document.getElementById('debug-file-input');
const shutterButton = document.getElementById('shutter-button');
const scanCountVal = document.getElementById('scan-count-val');
const closeResultsBtn = document.getElementById('close-results-btn');

// モーダル要素
const warningModal = document.getElementById('warning-modal');
const warningCloseBtn = document.getElementById('warning-close-btn');
const apiModal = document.getElementById('api-modal');
const apiSetupTrigger = document.getElementById('api-setup-trigger');
const apiKeyInput = document.getElementById('api-key-input');
const apiSaveBtn = document.getElementById('api-save-btn');
const apiCancelBtn = document.getElementById('api-cancel-btn');

// デバッグ/テスト用画像オブジェクト
let debugImage = null;

// ==========================================
// 3. ローカルセーフガード (1日30回制限)
// ==========================================
const LIMIT_MAX = 30;

function getTodayString() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const date = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

function checkSafeguard() {
  const today = getTodayString();
  const lastScanDate = localStorage.getItem('ls_last_scan_date');
  let currentCount = parseInt(localStorage.getItem('ls_scan_count') || '0', 10);

  if (lastScanDate !== today) {
    currentCount = 0;
    localStorage.setItem('ls_scan_count', '0');
    localStorage.setItem('ls_last_scan_date', today);
  }

  scanCountVal.textContent = currentCount;

  if (currentCount >= LIMIT_MAX) {
    scanCountVal.classList.add('warning');
    return false;
  } else {
    scanCountVal.classList.remove('warning');
    return true;
  }
}

function incrementSafeguardCount() {
  const currentCount = parseInt(localStorage.getItem('ls_scan_count') || '0', 10);
  const nextCount = currentCount + 1;
  localStorage.setItem('ls_scan_count', nextCount.toString());
  scanCountVal.textContent = nextCount;
  
  if (nextCount >= LIMIT_MAX) {
    scanCountVal.classList.add('warning');
  }
  return nextCount;
}

// ==========================================
// 4. WebRTC 背面カメラ制御
// ==========================================
let mediaStream = null;

async function startCamera() {
  if (mediaStream) {
    mediaStream.getTracks().forEach(track => track.stop());
  }

  const constraintsList = [
    {
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      },
      audio: false
    },
    {
      video: { facingMode: "environment" },
      audio: false
    },
    {
      video: true,
      audio: false
    }
  ];

  for (let i = 0; i < constraintsList.length; i++) {
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia(constraintsList[i]);
      videoElement.srcObject = mediaStream;
      
      videoElement.setAttribute('playsinline', true);
      videoElement.setAttribute('autoplay', true);
      videoElement.setAttribute('muted', true);
      
      await new Promise((resolve) => {
        videoElement.onloadedmetadata = () => {
          videoElement.play().then(resolve);
        };
      });
      
      console.log('Camera started successfully with constraints index:', i);
      break;
    } catch (err) {
      console.warn(`Camera constraint index ${i} failed:`, err);
      if (i === constraintsList.length - 1) {
        alert('カメラの起動に失敗しました。カメラへのアクセス権限を許可してください。');
      }
    }
  }
}

// ==========================================
// 5. Canvas 画像切り出し (Base64 JPEG変換 & 自動リサイズ)
// ==========================================
function captureFrame() {
  let srcWidth = videoElement.videoWidth;
  let srcHeight = videoElement.videoHeight;
  let source = videoElement;

  if (debugImage) {
    srcWidth = debugImage.naturalWidth;
    srcHeight = debugImage.naturalHeight;
    source = debugImage;
  }

  if (srcWidth === 0 || srcHeight === 0) {
    console.error('Video resolution not ready.');
    return null;
  }

  // API通信量削減のため、画像の長辺を最大1024pxに制限してリサイズ
  const MAX_SIZE = 1024;
  let targetWidth = srcWidth;
  let targetHeight = srcHeight;

  if (srcWidth > MAX_SIZE || srcHeight > MAX_SIZE) {
    if (srcWidth > srcHeight) {
      targetWidth = MAX_SIZE;
      targetHeight = Math.round((srcHeight * MAX_SIZE) / srcWidth);
    } else {
      targetHeight = MAX_SIZE;
      targetWidth = Math.round((srcWidth * MAX_SIZE) / srcHeight);
    }
  }

  canvasElement.width = targetWidth;
  canvasElement.height = targetHeight;

  const context = canvasElement.getContext('2d');
  context.drawImage(source, 0, 0, targetWidth, targetHeight);

  // JPEG 75%品質で圧縮することで、データ送信量を10分の1以下にし、API応答を大幅に高速化 (5秒 ➔ 1~2秒)
  const dataUrl = canvasElement.toDataURL('image/jpeg', 0.75);
  return dataUrl.split(',')[1];
}

// ==========================================
// 6. Gemini API 通信 (中国料理識別 & 座標・栄養素検出)
// ==========================================
async function sendScanToGeminiAPI(base64Image) {
  if (currentApiKey === "YOUR_API_KEY_HERE" || !currentApiKey) {
    showApiModal();
    throw new Error("APIキーが設定されていません。UI右下の⚙️アイコンから設定してください。");
  }

  const genAI = new GoogleGenerativeAI(currentApiKey);
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json" }
  });

  const prompt = `Analyze this food image. Detect all individual food dishes/items on the tray or plate (such as rice, soup, meat dishes, side dishes).
For each detected food item, output:
1. its name in Chinese (simplified, concise and specific, e.g., "米饭", "叉烧", "西红柿炒鸡蛋", "汤")
2. its category: choose exactly one from ["STAPLE", "PROTEIN", "VEGETABLE", "SOUP", "DEFAULT"]
3. its estimated calories (an integer in kcal, e.g., 260)
4. its estimated primary nutrient with weight (e.g., "CARB: 58g", "FAT: 12g", "PROTEIN: 18g")
5. its 2D bounding box coordinate in the image.

The bounding box coordinates must be normalized to a 0-1000 scale, represented as [ymin, xmin, ymax, xmax].
- ymin: Distance from the top edge (0-1000)
- xmin: Distance from the left edge (0-1000)
- ymax: Distance from the bottom edge (0-1000)
- xmax: Distance from the right edge (0-1000)

Return the results ONLY as a JSON array of objects, conforming to this schema:
[
  {
    "name": "料理名(中国語)",
    "category": "STAPLE | PROTEIN | VEGETABLE | SOUP | DEFAULT",
    "calories": 260,
    "nutrient": "CARB: 58g",
    "box_2d": [ymin, xmin, ymax, xmax]
  }
]`;

  try {
    const result = await model.generateContent([
      prompt,
      {
        inlineData: {
          data: base64Image,
          mimeType: "image/jpeg"
        }
      }
    ]);

    const responseText = result.response.text();
    console.log("Gemini Raw Response:", responseText);
    return JSON.parse(responseText);
  } catch (error) {
    const errText = error.message.toLowerCase();
    // 503 (High Demand) や一時的エラーの際、自動で安定性の高い gemini-1.5-flash へ切り替えて再試行
    if (errText.includes("503") || errText.includes("demand") || errText.includes("temporary") || errText.includes("busy") || errText.includes("overloaded")) {
      console.warn("gemini-2.5-flash is busy. Falling back to gemini-1.5-flash...");
      try {
        const fallbackModel = genAI.getGenerativeModel({
          model: "gemini-1.5-flash",
          generationConfig: { responseMimeType: "application/json" }
        });
        const result = await fallbackModel.generateContent([
          prompt,
          {
            inlineData: {
              data: base64Image,
              mimeType: "image/jpeg"
            }
          }
        ]);
        const responseText = result.response.text();
        console.log("Gemini Fallback Raw Response:", responseText);
        return JSON.parse(responseText);
      } catch (fallbackError) {
        throw new Error(`Gemini APIエラー (フォールバック試行も失敗): ${fallbackError.message}`);
      }
    }
    throw new Error(`Gemini APIエラー: ${error.message}`);
  }
}

// ==========================================
// 7. UI制御と演出
// ==========================================

async function executeScan() {
  if (!checkSafeguard()) {
    showWarningModal();
    return;
  }

  if (closeResultsBtn) {
    closeResultsBtn.style.display = 'none';
  }

  setScanningState(true);
  clearOverlayCanvas();

  try {
    const base64Image = captureFrame();
    if (!base64Image) {
      throw new Error("カメラフレームのキャプチャに失敗しました。");
    }

    const result = await sendScanToGeminiAPI(base64Image);
    incrementSafeguardCount();
    parseAndDisplayResults(result);

  } catch (error) {
    console.error('Scan Execution Error:', error);
    alert(`エラーが発生しました: ${error.message}`);
  } finally {
    setScanningState(false);
  }
}

function setScanningState(isScanning) {
  if (isScanning) {
    shutterButton.disabled = true;
    spatialLoadingContainer.style.display = 'flex';
  } else {
    shutterButton.disabled = false;
    spatialLoadingContainer.style.display = 'none';
  }
}

/**
 * Gemini APIのレスポンス結果をパースしてUIおよびCanvasへ描画指示
 */
function parseAndDisplayResults(apiResponse) {
  if (!Array.isArray(apiResponse) || apiResponse.length === 0) {
    alert("対象の料理を識別できませんでした。もう一度お試しください。");
    return;
  }

  // Canvas上にハイライト（ドット、破線、空中浮遊カード）を描画する
  drawDetections(apiResponse);

  if (closeResultsBtn) {
    closeResultsBtn.style.display = 'flex';
  }
}

/**
 * 境界ボックス内の簡易エッジ検出（ソーベルフィルタ）を行い、輪郭を描画する
 */
function detectEdgesAndDraw(ctx, srcCanvas, x, y, width, height, category, s, offsetX, offsetY, imageW, imageH) {
  if (width <= 0 || height <= 0) return;

  const srcCtx = srcCanvas.getContext('2d');
  
  const clampX = Math.max(0, Math.min(x, srcCanvas.width - 1));
  const clampY = Math.max(0, Math.min(y, srcCanvas.height - 1));
  const clampW = Math.max(1, Math.min(width, srcCanvas.width - clampX));
  const clampH = Math.max(1, Math.min(height, srcCanvas.height - clampY));

  const imgData = srcCtx.getImageData(clampX, clampY, clampW, clampH);
  const data = imgData.data;
  const w = imgData.width;
  const h = imgData.height;

  const gray = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i += 4) {
    gray[i / 4] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  const edges = [];
  const threshold = 35; 

  for (let cy = 1; cy < h - 1; cy += 3) { 
    for (let cx = 1; cx < w - 1; cx += 3) {
      const idx = cy * w + cx;

      const v00 = gray[idx - w - 1];
      const v02 = gray[idx - w + 1];
      const v10 = gray[idx - 1];
      const v12 = gray[idx + 1];
      const v20 = gray[idx + w - 1];
      const v22 = gray[idx + w + 1];

      const gx = -v00 + v02 - 2 * v10 + 2 * v12 - v20 + v22;
      const gy = -v00 - 2 * gray[idx - w] - v02 + v20 + 2 * gray[idx + w] + v22;
      const g = Math.sqrt(gx * gx + gy * gy);

      if (g > threshold) {
        edges.push({ x: clampX + cx, y: clampY + cy });
      }
    }
  }

  let edgeColor = 'rgba(30, 94, 72, 0.4)'; 
  if (category === 'PROTEIN') edgeColor = 'rgba(224, 82, 82, 0.4)'; 
  else if (category === 'VEGETABLE') edgeColor = 'rgba(242, 161, 52, 0.4)'; 
  else if (category === 'SOUP') edgeColor = 'rgba(52, 152, 219, 0.4)'; 

  ctx.fillStyle = edgeColor;
  
  const scaleX = imageW / srcCanvas.width;
  const scaleY = imageH / srcCanvas.height;
  
  edges.forEach(pt => {
    const cssX = offsetX + pt.x * scaleX * s;
    const cssY = offsetY + pt.y * scaleY * s;
    ctx.fillRect(cssX - 1, cssY - 1, 2, 2);
  });
}

/**
 * 検出された料理の座標点、破線リーダーライン、空中浮遊カードをレンダリングする
 */
function drawDetections(detections) {
  const imageW = debugImage ? debugImage.naturalWidth : videoElement.videoWidth;
  const imageH = debugImage ? debugImage.naturalHeight : videoElement.videoHeight;
  
  if (imageW === 0 || imageH === 0) return;
  
  // 表示コンテナ（CSSピクセルサイズ）を取得
  const rect = cardOverlayContainer.getBoundingClientRect();
  const containerW = rect.width || window.innerWidth;
  const containerH = rect.height || window.innerHeight;
  
  // Canvas解像度を表示サイズと 1:1 に同期
  overlayCanvas.width = containerW;
  overlayCanvas.height = containerH;

  const ctx = overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, containerW, containerH);
  cardOverlayContainer.innerHTML = ''; // 古いカードをクリア

  // object-fit: cover に伴うアスペクト比維持・拡大縮小・センタリングの計算
  const s = Math.max(containerW / imageW, containerH / imageH);
  const renderedW = imageW * s;
  const renderedH = imageH * s;
  const offsetX = (containerW - renderedW) / 2;
  const offsetY = (containerH - renderedH) / 2;

  // 配置済みのカード位置を記録する配列 (衝突検知用)
  const placedCards = [];

  detections.forEach((det, idx) => {
    const box = det.box_2d;
    if (!box || box.length !== 4) return;

    // 画像実解像度上の座標値
    const ymin = (box[0] / 1000) * imageH;
    const xmin = (box[1] / 1000) * imageW;
    const ymax = (box[2] / 1000) * imageH;
    const xmax = (box[3] / 1000) * imageW;

    const x = xmin;
    const y = ymin;
    const w = xmax - xmin;
    const h = ymax - ymin;

    // 1. 座標点 (ドット) の画像上での中心を算出し、CSS座標系へマッピング
    const centerX_img = xmin + w / 2;
    const centerY_img = ymin + h / 2;
    
    const centerX = offsetX + centerX_img * s;
    const centerY = offsetY + centerY_img * s;

    // 2. 空中浮遊カードの配置座標計算 (CSSピクセル単位)
    const cardW = 165; 
    const cardH = 68;
    
    let cardX = 0;
    let cardY = centerY - 95; // 初期位置 (ドットより少し上)
    
    // 画面の左右どちらにあるかで配置側を変える (中心点基準)
    if (centerX > containerW / 2) {
      cardX = centerX - cardW - 40; // 左側に配置
    } else {
      cardX = centerX + 40; // 右側に配置
    }

    // 衝突回避ロジック：配置済みの他のカードと重なる場合は、Y座標をさらに上に持ち上げる
    const pxCardWOffset = cardW + 15; // 横方向の重なり判定マージン
    const pxCardHOffset = cardH + 10; // 縦方向の重なり判定マージン
    
    let collision = true;
    let attempts = 0;
    while (collision && attempts < 15) {
      collision = false;
      for (const other of placedCards) {
        const overlapX = Math.abs(cardX - other.x) < pxCardWOffset;
        const overlapY = Math.abs(cardY - other.y) < pxCardHOffset;
        if (overlapX && overlapY) {
          cardY -= 75; // 重なっている場合、さらに75px上に持ち上げる
          collision = true;
          break;
        }
      }
      attempts++;
    }

    // 画面外（コンテナ内）にはみ出さないようクランプ
    cardX = Math.max(10, Math.min(cardX, containerW - cardW - 10));
    cardY = Math.max(20, Math.min(cardY, containerH - cardH - 120)); // 下部メニューバー（約120px）にかぶらないように

    // 配置済みリストに登録
    placedCards.push({ x: cardX, y: cardY });

    // 3. リーダーラインの終点 (カードの接続ポイント)
    let lineEndX = cardX;
    let lineEndY = cardY + cardH / 2;
    
    // カードが左側にある場合、接続点はカードの右辺中央
    if (centerX > containerW / 2) {
      lineEndX = cardX + cardW;
    }

    // 4. 破線リーダーラインの描画 (Canvas - CSSピクセル単位なので線幅が正確に表示される)
    let themeColor = '#1e5e48';
    if (det.category === 'PROTEIN') themeColor = '#e05252';
    else if (det.category === 'VEGETABLE') themeColor = '#f2a134';
    else if (det.category === 'SOUP') themeColor = '#3498db';

    ctx.strokeStyle = themeColor;
    ctx.lineWidth = 2.0;
    ctx.setLineDash([4, 4]); // 破線
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(lineEndX, lineEndY);
    ctx.stroke();
    ctx.setLineDash([]); 

    // 5. 座標点 (ドット) の描画 (Canvas)
    ctx.beginPath();
    ctx.arc(centerX, centerY, 6, 0, 2 * Math.PI);
    ctx.fillStyle = themeColor;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // 6. 簡易エッジ検出による料理 of 輪郭ハイライト
    const scaleFactorX = canvasElement.width / imageW;
    const scaleFactorY = canvasElement.height / imageH;
    detectEdgesAndDraw(
      ctx, 
      canvasElement, 
      x * scaleFactorX, 
      y * scaleFactorY, 
      w * scaleFactorX, 
      h * scaleFactorY, 
      det.category,
      s,
      offsetX,
      offsetY,
      imageW,
      imageH
    );

    // 7. 空中浮遊カード (HTML要素) の動的生成
    const cardElement = document.createElement('div');
    cardElement.className = `floating-card card-${det.category.toLowerCase()}`;
    
    // CSSピクセル単位の絶対座標で配置
    cardElement.style.left = `${cardX}px`;
    cardElement.style.top = `${cardY}px`;

    cardElement.innerHTML = `
      <div class="card-category label-${det.category.toLowerCase()}">${det.category}</div>
      <div class="card-title">${det.name}</div>
      <div class="card-nutrient">${det.calories} kcal &nbsp; ${det.nutrient}</div>
    `;

    cardOverlayContainer.appendChild(cardElement);

    // トランジションを有効化するためにミリ秒遅らせて active クラスを追加
    setTimeout(() => {
      cardElement.classList.add('active');
    }, 50);
  });
}

function clearOverlayCanvas() {
  if (overlayCanvas) {
    const ctx = overlayCanvas.getContext('2d');
    ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  }
  if (cardOverlayContainer) {
    cardOverlayContainer.innerHTML = '';
  }
}

/**
 * 識別失敗時の表示
 */
function displayFailure(message) {
  clearOverlayCanvas();
  alert(message);
}

/**
 * モーダル操作
 */
function showWarningModal() {
  warningModal.classList.add('active');
}

function closeWarningModal() {
  warningModal.classList.remove('active');
}

function showApiModal() {
  apiKeyInput.value = currentApiKey === "YOUR_API_KEY_HERE" ? "" : currentApiKey;
  apiModal.classList.add('active');
}

function closeApiModal() {
  apiModal.classList.remove('active');
}

function saveApiKey() {
  const newKey = apiKeyInput.value.trim();
  if (newKey) {
    currentApiKey = newKey;
    localStorage.setItem('vision_api_key', newKey);
    alert('APIキーを一時保存しました。(ブラウザのキャッシュ内に保存されます)');
  } else {
    currentApiKey = API_KEY;
    localStorage.removeItem('vision_api_key');
    alert('デフォルトのAPIキー設定に戻しました。');
  }
  closeApiModal();
}

// ==========================================
// 8. イベントリスナーの登録 & 初期化
// ==========================================
window.addEventListener('DOMContentLoaded', () => {
  checkSafeguard();
  startCamera();

  // スキャン（シャッター）ボタン
  shutterButton.addEventListener('click', executeScan);

  // 警告モーダル閉じる
  warningCloseBtn.addEventListener('click', closeWarningModal);

  // 結果クリア・カメラ戻るボタン
  if (closeResultsBtn) {
    closeResultsBtn.addEventListener('click', () => {
      clearOverlayCanvas();
      closeResultsBtn.style.display = 'none';
      
      // テスト画像をクリアしてカメラに戻す
      debugImage = null;
      debugImagePreview.style.display = 'none';
      debugImagePreview.src = '';
      if (debugFileInput) {
        debugFileInput.value = '';
      }
      
      if (videoElement) {
        videoElement.play().catch(err => console.warn("Failed to play video:", err));
      }
    });
  }

  // API設定モーダル関連
  apiSetupTrigger.addEventListener('click', showApiModal);
  apiCancelBtn.addEventListener('click', closeApiModal);
  apiSaveBtn.addEventListener('click', saveApiKey);
  
  apiModal.addEventListener('click', (e) => {
    if (e.target === apiModal) closeApiModal();
  });
  warningModal.addEventListener('click', (e) => {
    if (e.target === warningModal) closeWarningModal();
  });

  // テスト用画像スキャン (📂ボタン) 関連の処理
  if (debugFileTrigger && debugFileInput) {
    debugFileTrigger.addEventListener('click', () => {
      debugFileInput.click();
    });

    debugFileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (event) => {
        const img = new Image();
        img.onload = () => {
          debugImage = img;
          debugImagePreview.src = event.target.result;
          debugImagePreview.style.display = 'block';
          
          if (videoElement) {
            videoElement.pause();
          }
          clearOverlayCanvas();
          alert('画像を読み込みました。中央のスキャンボタンを押して解析を開始してください。');
        };
        img.src = event.target.result;
      };
      reader.readAsDataURL(file);
    });
  }
});

// PWA Service Worker の登録
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then((registration) => {
        console.log('ServiceWorker registration successful with scope: ', registration.scope);
      }, (err) => {
        console.log('ServiceWorker registration failed: ', err);
      });
  });
}
