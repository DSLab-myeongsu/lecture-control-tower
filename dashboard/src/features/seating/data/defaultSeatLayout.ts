import { numberSeats, getOnlineSeatPositions } from "../utils/seatLayout";

const DEFAULT_ROWS = 6;
const DEFAULT_ONSITE_COLUMNS = 10;
const DEFAULT_ONLINE_COUNT = 12;
const DEFAULT_ONLINE_ROWS = DEFAULT_ROWS;
export const INITIAL_GRID_COLUMNS =
  DEFAULT_ONSITE_COLUMNS +
  1 +
  Math.ceil(DEFAULT_ONLINE_COUNT / DEFAULT_ONLINE_ROWS) +
  1;
export const INITIAL_GRID_ROWS = DEFAULT_ROWS + 1;
export const INITIAL_SEATS = numberSeats([
  ...Array.from(
    { length: DEFAULT_ROWS * DEFAULT_ONSITE_COLUMNS },
    (_, index) => ({
      id: `seat-${index + 1}`,
      row: Math.floor(index / DEFAULT_ONSITE_COLUMNS),
      column: index % DEFAULT_ONSITE_COLUMNS,
    }),
  ),
  ...getOnlineSeatPositions(
    DEFAULT_ONLINE_ROWS,
    DEFAULT_ONSITE_COLUMNS,
    DEFAULT_ONLINE_COUNT,
  ).map((position, index) => ({
    id: `online-${index + 1}`,
    ...position,
  })),
]);
