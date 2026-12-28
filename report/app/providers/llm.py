"""OpenRouter로 모델을 호출하고 정해진 형식의 응답을 받는다."""

import base64
import os
import random
import ssl
import threading
from collections.abc import Callable, Mapping
from typing import Any, TypeVar

import httpx
import truststore
from app.settings import where
from pydantic import BaseModel, ValidationError

URL = "https://openrouter.ai/api/v1/chat/completions"
DEFAULT_MODEL = "openai/gpt-6-luna"

# 일부 제공 업체가 지원하지 않는 규칙은 요청에서 제외하고, 응답을 받은 뒤 pydantic으로 확인한다.
UNSUPPORTED = {
    "default",
    "title",
    "minLength",
    "maxLength",
    "pattern",
    "minimum",
    "maximum",
}

# 일시적인 오류의 재시도 대기 시간(초)
RETRY_WAITS = (2, 6, 15)

# 요청 한도 초과(HTTP 429)의 재시도 대기 시간(초)
BUSY_WAITS = (2, 6, 15, 30, 30)

TRANSIENT = {408, 409, 425, 429, 500, 502, 503, 504, 524, 529}

# 키, 잔액, 모델 이름 문제는 재시도하지 않는다.
FATAL = {401, 402, 404}

T = TypeVar("T", bound=BaseModel)


class LLMError(RuntimeError):
    """모델 호출에 실패했거나 응답 형식이 맞지 않는 경우의 오류"""


class LLMStop(LLMError):
    """비용 상한이나 키 문제처럼 다음 호출도 실패하는 오류. 현재 리포트의 작업을 중단한다."""


class CostLimit(LLMStop):
    """비용 상한에 도달한 경우의 오류"""


class AnswerRefused(LLMError):
    """형식은 맞지만 내용 검사를 통과하지 못한 경우의 오류. answer는 마지막 응답이다."""

    def __init__(self, message: str, answer: BaseModel):
        super().__init__(message)
        self.answer = answer


class TransientError(LLMError):
    """재시도할 수 있는 일시적인 오류"""

    def __init__(self, message: str, wait: float = 0, busy: bool = False):
        super().__init__(message)

        # 제공 업체가 지정한 대기 시간(초)
        self.wait = wait

        # 요청 한도 초과로 거절되었는지 여부
        self.busy = busy


class Meter:
    """여러 모델의 비용을 합산하고, 상한을 넘으면 다음 호출을 차단한다.

    리포트마다 하나씩 만들며, total에는 전체 실행의 비용을 합산하고 그 상한도 함께 적용한다.
    """

    def __init__(
        self,
        limit_usd: float | None = None,
        total: "Meter | None" = None,
        name: str = "모델 비용",
    ):
        self.cost_usd = 0.0
        self.limit_usd = limit_usd
        self.name = name
        self._total = total
        self._lock = threading.Lock()
        self._stopped = False
        self._stop_event = threading.Event()
        self._children: list[threading.Event] = []
        if total is not None:
            total._register_child_stop(self._stop_event)

    def _register_child_stop(self, event: threading.Event) -> None:
        with self._lock:
            if self._stopped:
                event.set()
            else:
                self._children.append(event)

    def _unregister_child_stop(self, event: threading.Event) -> None:
        with self._lock:
            try:
                self._children.remove(event)
            except ValueError:
                pass

    def close(self) -> None:
        """상위 Meter에 등록된 종료 이벤트 참조를 해제한다."""
        if self._total is not None:
            self._total._unregister_child_stop(self._stop_event)

    def stop(self) -> None:
        """이미 전송한 호출은 완료하고 다음 호출부터 차단한다."""
        with self._lock:
            self._stopped = True
            children = list(self._children)
        self._stop_event.set()
        for child in children:
            child.set()

    def wait(self, seconds: float) -> None:
        """재시도 대기 중 종료 신호가 들어오면 즉시 중단한다."""
        self.check()
        if seconds <= 0:
            return
        self._stop_event.wait(seconds)
        self.check()

    def add(self, cost: float) -> None:
        with self._lock:
            self.cost_usd += cost
        if self._total:
            self._total.add(cost)

    def check(self) -> None:
        if self._stopped:
            raise LLMStop("실행을 멈췄습니다.")
        with self._lock:
            current_cost = self.cost_usd
        if self.limit_usd is not None and current_cost >= self.limit_usd:
            raise CostLimit(
                f"{self.name}이 상한 {self.limit_usd}달러에 닿아 멈췄습니다."
            )
        if self._total:
            self._total.check()


def strict_schema(schema: type[BaseModel]) -> dict:
    """모든 항목을 필수로 지정하고, 제공 업체마다 지원 여부가 다른 규칙을 제외한다."""

    def clean(node: Any) -> Any:
        if isinstance(node, list):
            return [clean(n) for n in node]
        if not isinstance(node, dict):
            return node
        if "$ref" in node:
            return {"$ref": node["$ref"]}

        result = {}

        for key, value in node.items():
            # 이 안의 key는 규칙이 아니라 항목 이름이다.
            if key in ("properties", "$defs"):
                result[key] = {name: clean(child) for name, child in value.items()}
            elif key not in UNSUPPORTED:
                result[key] = clean(value)

        if "properties" in result:
            result["required"] = list(result["properties"])

        return result

    return clean(schema.model_json_schema())


def with_images(user: str, images: Mapping[str, bytes] | None) -> str | list[dict]:
    if not images:
        return user

    parts: list[dict] = [{"type": "text", "text": user}]

    for name, image in images.items():
        url = "data:image/jpeg;base64," + base64.b64encode(image).decode()

        parts += [
            {"type": "text", "text": f"[{name}]"},
            {"type": "image_url", "image_url": {"url": url}},
        ]

    return parts


def create_http_client(timeout: float = 180) -> httpx.Client:
    """운영체제의 신뢰할 수 있는 인증서를 사용하는 HTTP 클라이언트를 생성한다."""

    ssl_context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)

    return httpx.Client(
        timeout=timeout,
        verify=ssl_context,
    )


class LLM:
    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        client: httpx.Client | None = None,
        meter: Meter | None = None,
    ):
        self.model = model
        self.meter = meter or Meter()
        self._key = api_key
        self._owns_client = client is None
        self._client = client or create_http_client(timeout=180)

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    @property
    def cost_usd(self) -> float:
        return self.meter.cost_usd

    @classmethod
    def from_env(
        cls,
        model_key: str = "LLM_MODEL",
        default: str = DEFAULT_MODEL,
        meter: Meter | None = None,
        timeout: float = 180,
    ) -> "LLM":
        key = os.environ.get("OPENROUTER_API_KEY", "").strip()

        if not key:
            raise LLMStop(
                f"OpenRouter 키가 없습니다. {where('OPENROUTER_API_KEY')}에 키를 넣어 주세요."
            )

        instance = cls(
            key,
            os.environ.get(model_key, "").strip() or default,
            create_http_client(timeout=timeout),
            meter,
        )
        instance._owns_client = True
        return instance

    def ask(
        self,
        system: str,
        user: str,
        schema: type[T],
        check: Callable[[T], None] | None = None,
        attempts: int = 3,
        images: Mapping[str, bytes] | None = None,
    ) -> T:
        """응답이 schema와 맞지 않거나 check에서 ValueError가 발생하면 이유를 전달하고 다시 요청한다.

        images는 이름과 JPEG 그림이며, 모델이 구분할 수 있도록 이름을 먼저 전달한다.
        """

        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": with_images(user, images)},
        ]

        error: ValueError | None = None
        result: T | None = None

        for _ in range(attempts):
            self.meter.check()
            answer = self._post(messages, schema)
            result = None

            try:
                result = schema.model_validate_json(answer)

                if check:
                    check(result)

                return result

            except ValueError as e:
                # pydantic의 ValidationError도 ValueError에 포함된다.
                error = e

                messages = messages[:2] + [
                    {"role": "assistant", "content": answer},
                    {
                        "role": "user",
                        "content": f"아래 문제를 고쳐 전체를 다시 답하세요.\n{describe(e)}",
                    },
                ]

        if result is not None:
            raise AnswerRefused(
                f"{self.model}의 답이 검사를 통과하지 못했습니다.\n{error}",
                result,
            ) from error

        raise LLMError(
            f"{self.model}의 답이 {schema.__name__} 형식과 맞지 않습니다.\n{describe(error)}"
        ) from error

    def _post(self, messages: list[dict], schema: type[BaseModel]) -> str:
        body = {
            "model": self.model,
            "messages": messages,
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": schema.__name__,
                    "strict": True,
                    "schema": strict_schema(schema),
                },
            },
            # 입력을 학습에 사용하거나 형식 지정을 지원하지 않는 제공 업체는 제외한다.
            "provider": {
                "data_collection": "deny",
                "require_parameters": True,
            },
        }

        data = self._send(body)

        return data["choices"][0]["message"].get("content") or ""

    def _send(self, body: dict) -> dict:
        """일시적인 오류는 대기 후 다시 요청한다."""

        tries = 0

        while True:
            try:
                return self._send_once(body)

            except TransientError as e:
                waits = BUSY_WAITS if e.busy else RETRY_WAITS

                if tries >= len(waits):
                    raise

                # 함께 거절된 호출이 동시에 재시도하지 않도록 대기 시간을 분산하되 종료 신호 시 즉시 중단한다.
                self.meter.wait(
                    max(
                        waits[tries] * random.uniform(1, 1.3),
                        min(e.wait, 30),
                    )
                )

                tries += 1

    def _send_once(self, body: dict) -> dict:
        try:
            response = self._client.post(
                URL,
                json=body,
                headers={"Authorization": f"Bearer {self._key}"},
            )

        except httpx.HTTPError as e:
            raise TransientError(f"OpenRouter에 연결하지 못했습니다: {e}") from e

        if response.status_code != 200:
            wait = response.headers.get("retry-after", "").strip()
            try:
                wait_seconds = max(0.0, float(wait)) if wait else 0.0
            except ValueError:
                wait_seconds = 0.0

            raise failure(
                response.status_code,
                response.text[:300],
                wait_seconds,
            )

        try:
            data = response.json()

        except ValueError as e:
            raise TransientError("OpenRouter의 답이 중간에 끊겼습니다.") from e

        self.meter.add((data.get("usage") or {}).get("cost") or 0.0)

        # 제공 업체의 오류는 상태 코드 200과 함께 응답 최상위나 choices 안에 포함될 수 있다.
        choices = data.get("choices") or [{}]

        if error := data.get("error") or choices[0].get("error"):
            code = error.get("code") if isinstance(error, dict) else None

            raise failure(code or 502, str(error)[:300])

        if not choices[0].get("message"):
            raise TransientError(f"OpenRouter가 빈 답을 보냈습니다: {str(data)[:300]}")

        return data


def failure(code: int | str, detail: str, wait: float = 0) -> LLMError:
    """오류 코드에 따라 재시도할 오류와 작업을 중단할 오류를 구분한다."""

    code = int(code) if str(code).isdecimal() else 502
    message = f"OpenRouter 오류 {code}: {detail}"

    if code in TRANSIENT:
        return TransientError(message, wait, busy=code == 429)

    return LLMStop(message) if code in FATAL else LLMError(message)


def describe(error: ValueError | None) -> str:
    if isinstance(error, ValidationError):
        return "\n".join(
            f"- {'.'.join(map(str, e['loc'])) or '전체'}: {e['msg']}"
            for e in error.errors()[:10]
        )

    return str(error)
