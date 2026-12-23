// JPEG 원본은 저널, 이벤트 스트림 및 대시보드 목록에 포함하지 않는다.
export function createAttachments() {
  const images = new Map();
  const maxSize = 3 * 1024 * 1024;
  let size = 0;
  function remove(id) {
    const item = images.get(id);
    if (!item) return;
    size -= item.image.length;
    clearTimeout(item.timer);
    images.delete(id);
  }
  return {
    validate(image) {
      if (!image) return null;
      if (
        typeof image !== "string" ||
        image.length > maxSize ||
        !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(image) ||
        !Buffer.from(image.slice(23), "base64")
          .subarray(-2)
          .equals(Buffer.from([255, 217]))
      )
        return "3MB 이하의 JPEG 화면만 첨부할 수 있어요.";
      if (size + image.length > 96 * 1024 * 1024)
        return "화면 저장 공간이 부족해요. 화면을 제외하고 보내 주세요.";
      return null;
    },
    save(id, image) {
      if (!image || images.has(id)) return;
      const timer = setTimeout(() => remove(id), 30 * 60_000);
      timer.unref();
      images.set(id, { image, timer });
      size += image.length;
    },
    get: (id) => images.get(id)?.image,
    remove,
    clear() {
      for (const id of images.keys()) remove(id);
    },
  };
}
