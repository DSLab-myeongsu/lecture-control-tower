"""설문 검증 및 결과 집계 공통 로직."""

from .questions import LEGACY_PACE, SEAT, SEAT_LIMIT

TEXT_LIMIT = 600


def valid_seat(value):
    return 1 <= len(value) <= SEAT_LIMIT and value.isascii() and value.isdecimal()


def rating_average(question, counts):
    points = [
        (point, counts[label]) for point, label in enumerate(question.options, start=1)
    ]
    answered = sum(count for _, count in points)
    if answered:
        return sum(point * count for point, count in points) / answered
    return None


def survey_result_questions(course, rows):
    if any(LEGACY_PACE.key in answers for _, answers in rows):
        return (*course.questions, LEGACY_PACE)
    return course.questions


def seat_response_groups(survey_rows, evaluation_rows, seat_search):
    groups = {}
    search_key = seat_search.casefold()
    for category, entries in (("survey", survey_rows), ("evaluation", evaluation_rows)):
        for timestamp, answers in entries:
            seat = answers.get(SEAT.key, "").strip()
            key = seat.casefold()
            if search_key in key:
                group = groups.setdefault(
                    key, {"seat": seat, "survey": [], "evaluation": []}
                )
                group[category].append((timestamp, answers))
    return [groups[key] for key in sorted(groups, key=lambda key: (not key, key))]


def csv_cell(value):
    if value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
        return "'" + value
    return value
