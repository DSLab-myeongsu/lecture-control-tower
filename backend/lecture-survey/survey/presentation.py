"""화면 요청을 표현하는 백엔드 응답 모델."""

from dataclasses import dataclass


@dataclass(frozen=True)
class View:
    name: str
    args: tuple
    kwargs: dict


def view(name, *args, **kwargs):
    return View(name, args, kwargs)
