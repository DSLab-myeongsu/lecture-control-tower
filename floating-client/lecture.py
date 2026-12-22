"""Desktop transport. Only the Python process holds the class credentials."""
import http.client
import base64
import json
import os
from pathlib import Path
import threading
import uuid
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit


class Lecture:
    def __init__(self, url, directory=None):
        address = urlsplit(url)
        if (address.scheme != "https" and not (
                address.scheme == "http" and address.hostname in {"localhost", "127.0.0.1"})):
            raise ValueError("수강생 서버에는 HTTPS 또는 로컬 주소가 필요해요.")
        if not address.hostname or address.username or address.path not in ("", "/") or address.query or address.fragment:
            raise ValueError("서버 주소를 확인해 주세요.")
        self.address = address
        self.origin = f"{address.scheme}://{address.netloc}"
        self.directory = Path(directory or os.environ["LOCALAPPDATA"]) / "LectureControlTower"
        self.survey_endpoint = os.environ.get("LCT_SURVEY_URL", "").strip()
        if not self.survey_endpoint and address.hostname in {"localhost", "127.0.0.1"}:
            self.survey_endpoint = "http://127.0.0.1:8100/survey"
        self.instance = "" if address.port in (None, 3000, 443 if address.scheme == "https" else 80) else f"-{address.port}"
        self.pair = self.directory / f"pair{self.instance}.json"
        self.client = str(uuid.uuid4())
        self.connect_id = str(uuid.uuid4())
        self.seat = self.token = self.run = None
        self.ticket = None
        self.lock = threading.RLock()

    def _post(self, action, extra, request_id=None):
        cls = http.client.HTTPSConnection if self.address.scheme == "https" else http.client.HTTPConnection
        connection = cls(self.address.hostname, self.address.port, timeout=7)
        headers = {"Content-Type": "application/json"}
        data = {"clientId": self.client, **extra}
        packet = {"clientId": self.client, "id": request_id or str(uuid.uuid4()), "body": data}
        if self.run:
            packet["runId"] = self.run
            data["seatId"] = self.seat
        if action == "connect":
            headers["X-LCT-Access-Code-Base64"] = base64.b64encode(self.code.encode()).decode()
        else:
            headers.update({"X-LCT-Seat-Id": self.seat, "X-LCT-Client-Id": self.client,
                            "X-LCT-Run-Id": self.run})
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        try:
            connection.request("POST", "/api/student/" + action, json.dumps(packet).encode(), headers)
            response = connection.getresponse()
            result = json.loads(response.read())
            return {"status": response.status, "data": result}
        except (OSError, http.client.HTTPException, ValueError):
            return {"status": 503, "data": {"error": "서버에 연결할 수 없어요. 연결 상태를 확인해 주세요."}}
        finally:
            connection.close()

    def connect(self, seat, mode, code, share=False, ai=False):
        with self.lock:
            if self.token:
                return {"status": 409, "data": {"error": "이미 접속 중이에요."}}
            self.code = code
            self.registration = {"floating": True, "share": bool(share), "ai": bool(share and ai), "seatNumber": seat, "attendanceMode": mode}
            return self._register()

    def _register(self):
        result = self._post("connect", self.registration, self.connect_id)
        if result["status"] == 200:
            data = result["data"]
            self.seat, self.run, self.token = data["seatId"], data["runId"], data["sessionToken"]
            self.number = data["seatNumber"]
            self.connect_id = str(uuid.uuid4())
            return {
                "status": 200,
                "data": {
                    "seat": self.number,
                    "surveyAvailable": bool(self.survey_url()),
                },
            }
        return result

    def survey_url(self):
        with self.lock:
            if not self.token or not self.survey_endpoint:
                return None
            try:
                address = urlsplit(self.survey_endpoint)
                local = address.hostname in {"localhost", "127.0.0.1"}
                if (
                    not address.hostname
                    or address.username is not None
                    or address.password is not None
                    or address.fragment
                    or not (address.scheme == "https" or (local and address.scheme == "http"))
                ):
                    return None
                path = address.path if address.path not in ("", "/") else "/survey"
                # The server-assigned seat takes precedence over the deployment URL.
                query = [
                    (key, value)
                    for key, value in parse_qsl(address.query)
                    if key != "seat"
                ]
                query.append(("seat", str(self.number)))
                return urlunsplit(address._replace(path=path, query=urlencode(query)))
            except ValueError:
                return None

    def _publish(self, ticket):
        if ticket == self.ticket:
            return
        try:
            if ticket:
                self.directory.mkdir(parents=True, exist_ok=True)
                temporary = self.directory / (self.client + ".tmp")
                temporary.write_text(json.dumps({
                    **ticket, "serverUrl": self.origin, "seatId": self.seat,
                    "seatNumber": self.number, "clientId": self.client, "runId": self.run,
                }), encoding="utf8")
                temporary.replace(self.pair)
            elif self.pair.exists() and json.loads(self.pair.read_text(encoding="utf8"))["clientId"] == self.client:
                self.pair.unlink(missing_ok=True)
            self.ticket = ticket
        except (OSError, KeyError, ValueError):
            pass

    def send(self, action, extra, request_id=None):
        with self.lock:
            if not self.token or action not in {
                    "floating/sharing", "floating/state", "floating/signal", "floating/question",
                    "floating/cancel", "floating/help-image", "help-request", "help-cancel"}:
                return {"status": 403, "data": {"error": "접속을 확인해 주세요."}}
            result = self._post(action, extra, request_id)
            if action == "floating/sharing" and result["status"] == 200:
                self.registration.update(share=extra["share"], ai=extra["ai"])
                self._publish(None)
            if action == "floating/state":
                if result["status"] == 404:
                    result = self._register()
                    if result["status"] == 200:
                        result = self._post(action, extra)
                if result["status"] == 200:
                    self._publish(result["data"].pop("ticket", None))
                elif result["status"] in (401, 403, 409):
                    self._publish(None)
                    result["status"] = 410
            return result

    def leave(self):
        with self.lock:
            self._publish(None)
            if self.token:
                self._post("disconnect", {})
                self.token = self.code = None
