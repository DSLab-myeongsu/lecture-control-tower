export const ZERO_ONLINE_NUMBER: number;
export const ONLINE_CODE_HINT: string;
export function parseOnlineCode(value: unknown): number | null;
export function formatOnlineCode(seatNumber: number): string;
export function onlineNumberInOrder(seatNumber: number, order: number): number;
export function isOrderedOnlineNumber(seatNumber: number): boolean;
export function isEmptyOnlineNumber(seatNumber: number): boolean;
export function seatNumberText(
  seatId: string | null | undefined,
  seatNumber: number | null | undefined,
): string;
