// 서버 설정에서 STUN 주소만 추출하고 클라이언트의 자체 기본값은 사용하지 않는다.
export function stunIceServers(servers?: RTCIceServer[]): RTCIceServer[] {
  const urls = (Array.isArray(servers) ? servers : []).flatMap((server) =>
    (Array.isArray(server?.urls) ? server.urls : [server?.urls]).filter(
      (url) => typeof url === "string" && /^stuns?:[^\s]+$/i.test(url),
    ),
  );
  if (!urls.length) throw Error("STUN 서버 설정을 확인하세요.");
  return [{ urls }];
}
