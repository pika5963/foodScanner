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

  // API通信量削減のため、画像の長辺を最大800pxに制限してリサイズ
  const MAX_SIZE = 800;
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

  // JPEG 70%品質で圧縮することで、アップロードサイズを極小化しつつ、画質の粗さによる誤認識を防ぐ
  const dataUrl = canvasElement.toDataURL('image/jpeg', 0.70);
  return dataUrl.split(',')[1];
}

// ==========================================
// 6. Gemini API 通信 (中国料理識別 & 座標・栄養素検出)
// ==========================================
async function sendScanToGeminiAPI(base64Image, retryCount = 0) {
  if (currentApiKey === "YOUR_API_KEY_HERE" || !currentApiKey) {
    showApiModal();
    throw new Error("APIキーが設定されていません。UI右下の⚙️アイコンから設定してください。");
  }

  const genAI = new GoogleGenerativeAI(currentApiKey);
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: { responseMimeType: "application/json" }
  });

  const prompt = `Analyze this food image. Detect ALL individual food dishes, sides, soups, staples, or items placed on the tray or plate. Be very thorough: make sure to identify every single dish container/compartment on the tray (even small side dishes, eggs, vegetables, or condiments that constitute a dish).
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
    
    // 503 (High Demand)、429 (Rate Limit)、その他一時的なエラーの際、自動でウェイトを置いて同一モデルで再試行
    const isTemporaryError = errText.includes("503") || 
                             errText.includes("429") || 
                             errText.includes("demand") || 
                             errText.includes("temporary") || 
                             errText.includes("busy") || 
                             errText.includes("overloaded");

    if (isTemporaryError && retryCount < 3) {
      // 指数バックオフ: 1.5秒、3.0秒、6.0秒待機
      const waitTime = Math.pow(2, retryCount) * 1500;
      console.warn(`Gemini API is busy (attempt ${retryCount + 1}). Retrying in ${waitTime}ms... Error: ${error.message}`);
      
      await new Promise(resolve => setTimeout(resolve, waitTime));
      return sendScanToGeminiAPI(base64Image, retryCount + 1);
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

    // カメラ撮影時は、キャプチャした静止画をプレビューに固定表示してストリームを一時停止する
    if (!debugImage) {
      const dataUrl = 'data:image/jpeg;base64,' + base64Image;
      debugImagePreview.src = dataUrl;
      debugImagePreview.style.display = 'block';
      if (videoElement) {
        videoElement.style.display = 'none';
        videoElement.pause();
      }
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

// detectEdgesAndDraw (エッジ検出) は削除されました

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
    // 2. 空中浮遊カードの配置座標計算 (CSSピクセル単位) - カロリーのみに小型化したため120x44
    const cardW = 120; 
    const cardH = 44;
    
    let cardX = 0;
    let cardY = centerY - cardH / 2; // 初期位置はドットの真横
    
    // 画面の左右どちらにあるかで配置側を変える (右側の料理は右へ、左側の料理は左へ配置して線の交差を防ぐ)
    const isRightSide = centerX > containerW / 2;
    if (isRightSide) {
      cardX = centerX + 30; // 右側に配置
    } else {
      cardX = centerX - cardW - 30; // 左側に配置
    }

    // 衝突回避ロジック：配置済みの他のカードと重なる場合は、Y座標をさらにずらす
    const pxCardWOffset = cardW + 10; // 横方向の重なり判定マージン
    const pxCardHOffset = cardH + 8;  // 縦方向の重なり判定マージン
    
    const isUpperHalf = centerY < containerH / 2;
    let collision = true;
    let attempts = 0;
    while (collision && attempts < 15) {
      collision = false;
      
      // 画面端へのクランプ後の仮座標で重複判定を行うことで、クランプによって重なってしまう問題を防ぐ
      const tempCardX = Math.max(10, Math.min(cardX, containerW - cardW - 10));
      const tempCardY = Math.max(20, Math.min(cardY, containerH - cardH - 120));

      for (const other of placedCards) {
        const overlapX = Math.abs(tempCardX - other.x) < pxCardWOffset;
        const overlapY = Math.abs(tempCardY - other.y) < pxCardHOffset;
        if (overlapX && overlapY) {
          if (isUpperHalf) {
            cardY += 48; // 上半分の料理は下方向へ逃げる
          } else {
            cardY -= 48; // 下半分の料理は上方向へ逃げる
          }
          collision = true;
          break;
        }
      }
      attempts++;
    }

    // 画面外（コンテナ内）にはみ出さないようクランプ
    cardX = Math.max(10, Math.min(cardX, containerW - cardW - 10));
    cardY = Math.max(20, Math.min(cardY, containerH - cardH - 120)); // 下部メニューバーにかぶらないように

    // 配置済みリストに登録
    placedCards.push({ x: cardX, y: cardY });

    // 3. リーダーラインの終点 (カードの接続ポイント)
    let lineEndX = cardX;
    let lineEndY = cardY + cardH / 2;
    
    // 料理が左側にある（カードも左側）場合、接続点はカードの右辺中央
    if (!isRightSide) {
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

    // 6. 簡易エッジ検出による料理の輪郭ハイライトはユーザー要望により削除されました

    // 7. 空中浮遊カード (HTML要素) の動的生成
    const cardElement = document.createElement('div');
    cardElement.className = `floating-card card-${det.category.toLowerCase()}`;
    
    // CSSピクセル単位の絶対座標で配置
    cardElement.style.left = `${cardX}px`;
    cardElement.style.top = `${cardY}px`;

    // 栄養素テキスト(det.nutrient)を非表示にし、料理名とカロリーのみのスリム表示に変更
    cardElement.innerHTML = `
      <div class="card-category label-${det.category.toLowerCase()}">${det.category}</div>
      <div class="card-title">${det.name}</div>
      <div class="card-nutrient">${det.calories} kcal</div>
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
        videoElement.style.display = 'block';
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
            videoElement.style.display = 'none';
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
        
        // 新しい Service Worker が見つかった場合の監視
        registration.addEventListener('updatefound', () => {
          const newWorker = registration.installing;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              console.log('New Service Worker installed. Refreshing page...');
              window.location.reload();
            }
          });
        });
      }, (err) => {
        console.log('ServiceWorker registration failed: ', err);
      });
  });

  // コントローラーが切り替わった（アクティベートされた）際にページを強制リロード
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!refreshing) {
      refreshing = true;
      console.log('Controller changed. Reloading...');
      window.location.reload();
    }
  });
}
