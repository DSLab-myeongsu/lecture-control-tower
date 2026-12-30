const MAX_CAPTURE_LENGTH = 1_500_000;

// 화면 선택 창을 열지 않고 현재 Chrome 창의 활성 탭만 캡처한다.
export async function captureActiveTab(
  sender,
  chromeApi = chrome,
  { webOnly = false } = {},
) {
  const windowId =
    sender.tab?.windowId ?? (await chromeApi.windows.getLastFocused()).id;
  const [activeTab] = await chromeApi.tabs.query({ windowId, active: true });
  if (!activeTab || (sender.tab && sender.tab.id !== activeTab.id))
    throw Error("활성화된 Chrome 탭에서 캡처하세요.");
  if (webOnly && !/^https?:\/\//i.test(activeTab.url ?? ""))
    throw Error("일반 웹페이지에서만 자동 화면 캡처를 사용할 수 있습니다.");
  let image = await chromeApi.tabs.captureVisibleTab(windowId, {
    format: "jpeg",
    quality: 75,
  });
  // 캡처 중 탭이 전환되면 다른 페이지의 이미지가 첨부되지 않도록 폐기한다.
  const [currentTab] = await chromeApi.tabs.query({ windowId, active: true });
  if (
    currentTab?.id !== activeTab.id ||
    (webOnly && currentTab.url !== activeTab.url)
  )
    throw Error("캡처 중 활성 탭이 변경되었습니다. 다시 시도하세요.");
  if (image.length <= MAX_CAPTURE_LENGTH) return image;
  const bitmap = await createImageBitmap(await (await fetch(image)).blob());
  try {
    for (const maxDimension of [1280, 960, 640]) {
      const scale = Math.min(
        1,
        maxDimension / Math.max(bitmap.width, bitmap.height),
      );
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      );
      canvas
        .getContext("2d")
        .drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await canvas.convertToBlob({
        type: "image/jpeg",
        quality: 0.7,
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const chunks = [];
      for (let i = 0; i < bytes.length; i += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
      }
      image = "data:image/jpeg;base64," + btoa(chunks.join(""));
      if (image.length <= MAX_CAPTURE_LENGTH) return image;
    }
    throw Error("캡처 이미지가 너무 큽니다.");
  } finally {
    bitmap.close();
  }
}
