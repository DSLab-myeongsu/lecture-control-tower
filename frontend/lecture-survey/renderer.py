"""기존 HTML 및 CSS를 렌더링하는 프론트엔드 진입점."""

from pathlib import Path

from views import (
    dashboard,
    evaluation_entry,
    evaluation_report,
    landing_page,
    message,
    seat_dashboard,
    survey_page,
    survey_reset_page,
    thanks,
)

VIEWS = {
    function.__name__: function
    for function in (
        message,
        landing_page,
        survey_page,
        evaluation_entry,
        thanks,
        survey_reset_page,
        dashboard,
        seat_dashboard,
        evaluation_report,
    )
}


def render(view):
    if view.name == "stylesheet":
        static = Path(__file__).resolve().parent / "static"
        stylesheet = (static / "styles.css").read_bytes()
        if view.args[0]:
            stylesheet += b"\n" + (static / "dashboard.css").read_bytes()
        return stylesheet
    return VIEWS[view.name](*view.args, **view.kwargs)
