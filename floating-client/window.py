"""Borderless Windows host for the same widget used in the browser."""
import os
import subprocess
import sys
from pathlib import Path
from lecture import Lecture

import webview

TEST_MODE = os.environ.get('LCT_TEST_MODE') == '1'


def chrome_path():
    import winreg

    key = r"Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.OpenKey(hive, key) as entry:
                value, _ = winreg.QueryValueEx(entry, "")
            if Path(value).is_file():
                return Path(value)
        except OSError:
            pass
    for name in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        if name in os.environ:
            candidate = Path(os.environ[name]) / "Google/Chrome/Application/chrome.exe"
            if candidate.is_file():
                return candidate
    return None


class Controls:
    def open_survey(self):
        url = lecture.survey_url()
        if not url:
            return {"ok": False, "error": "이 강의의 사전 설문 주소를 확인해 주세요."}
        chrome = chrome_path()
        if not chrome:
            return {"ok": False, "error": "Chrome을 찾을 수 없어요."}
        try:
            subprocess.Popen([str(chrome), url])
        except OSError:
            return {"ok": False, "error": "Chrome에서 설문을 열지 못했어요."}
        return {"ok": True}

    def request_id(self):
        from uuid import uuid4
        return str(uuid4())

    def connect(self, seat, mode, code, share, ai):
        return lecture.connect(seat, mode, code, share, ai)

    def send(self, action, data, request_id):
        return lecture.send(action, data, request_id)

    def move(self, dx, dy):
        from System import Action
        from System.Drawing import Point
        from System.Windows.Forms import Screen
        form = window.native
        def move():
            left = form.Left + round(dx * form._scale)
            top = form.Top + round(dy * form._scale)
            area = Screen.FromPoint(Point(left + form.Width // 2, top + form.Height // 2)).WorkingArea
            form.Location = Point(max(area.Left, min(left, area.Right - form.Width)),
                                  max(area.Top, min(top, area.Bottom - form.Height)))
        form.Invoke(Action(move))

    def join(self):
        from System import Action
        from System.Drawing import Rectangle
        from System.Windows.Forms import Screen
        form = window.native

        def show():
            area = Screen.FromControl(form).WorkingArea
            width, height = round(360 * form._scale), min(area.Height - 16, round(522 * form._scale))
            form.Bounds = Rectangle(area.Right - 28 - width, max(area.Top, area.Bottom - (125 if TEST_MODE else 28) - height), width, height)
            form.Show()
            form.Activate()

        form.Invoke(Action(show))

    def layout(self, expanded, first=False):
        from System import Action
        from System.Drawing import Rectangle, Region
        from System.Drawing.Drawing2D import GraphicsPath
        from System.Windows.Forms import Screen

        form = window.native

        def apply():
            bounds = Screen.FromControl(form).WorkingArea
            scale = form._scale
            width = min(bounds.Width, round((360 if expanded else 68) * scale))
            height = min(bounds.Height, round((508 if expanded else 68) * scale))
            right = bounds.Right - 28 if first else form.Right
            bottom = bounds.Bottom - (round(95 * scale) + 28 if TEST_MODE else 28) if first else form.Bottom
            x = max(bounds.Left, min(right, bounds.Right) - width)
            y = max(bounds.Top, min(bottom, bounds.Bottom) - height)
            form.Bounds = Rectangle(x, y, width, height)
            path = GraphicsPath()
            if expanded:
                d = round(36 * scale)
                for left, top, angle in [(0, 0, 180), (width-d, 0, 270),
                                         (width-d, height-d, 0), (0, height-d, 90)]:
                    path.AddArc(left, top, d, d, angle, 90)
                path.CloseFigure()
            else:
                path.AddEllipse(0, 0, width, height)
            form.Region = Region(path)
            path.Dispose()
            form.TopMost = True
            form.Show()

        form.Invoke(Action(apply))

    def close(self):
        window.destroy()

    def capture(self):
        from ctypes import windll
        from System import Action, Convert
        from System.Drawing import Bitmap, Graphics
        from System.Drawing.Imaging import ImageFormat
        from System.IO import MemoryStream
        from System.Windows.Forms import Screen

        form = window.native
        result = None

        def snapshot():
            nonlocal result
            # Only include the monitor with the helper, including its taskbar.
            bounds = Screen.FromControl(form).Bounds
            bitmap = Bitmap(bounds.Width, bounds.Height)
            try:
                graphics = Graphics.FromImage(bitmap)
                try:
                    form.Hide()
                    # Allow a fresh desktop frame after the hide is composed.
                    windll.dwmapi.DwmFlush()
                    windll.dwmapi.DwmFlush()
                    graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size)
                finally:
                    graphics.Dispose()
                    form.Show()
                    form.Activate()

                stream = MemoryStream()
                try:
                    bitmap.Save(stream, ImageFormat.Jpeg)
                    result = Convert.ToBase64String(stream.ToArray())
                finally:
                    stream.Dispose()
            finally:
                bitmap.Dispose()

        form.Invoke(Action(snapshot))
        return "data:image/jpeg;base64," + result



def document():
    assets = Path(__file__).resolve().parent / "ui"
    def load(name):
        return (assets / name).read_text(encoding="utf8")
    return (load("index.html")
            .replace("<!--STYLE-->", "<style>" + load("widget.css") + "</style>")
            .replace("<!--SCRIPT-->", "<script>" + load("widget.js") + "</script>"))


if __name__ == "__main__":
    import ctypes
    import win32api
    import win32event
    lecture = Lecture(os.environ.get("LCT_SERVER_URL", "http://127.0.0.1:3000"))
    mutex = win32event.CreateMutex(None, False, r"Local\LectureControlTowerFloating" + lecture.instance)
    if win32api.GetLastError() == 183:
        ctypes.windll.user32.MessageBoxW(0, "이미 실행 중이에요. 화면의 원형 버튼을 확인해 주세요.", "실습 도우미", 64)
        sys.exit(0)
    html = document()
    title = "실습 도우미 · Lecture Control Tower"
    if TEST_MODE:
        title = "테스트 · " + title
        html = html.replace("</head>", "<style>:root{--blue:#08785a} #bubble{background:#08785a} .brand{font-size:14px}</style></head>")
        html = html.replace("</i>실습 도우미</strong>", "</i>테스트 도우미</strong>")
    window = webview.create_window(title, html=html, js_api=Controls(),
                                   width=68, height=68, min_size=(48, 48),
                                   frameless=True, easy_drag=False, shadow=False,
                                   on_top=True, hidden=True, resizable=False)
    try:
        webview.start(gui="edgechromium")
    finally:
        lecture.leave()
