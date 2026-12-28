declare module '*.txt' {
  const text: string;
  export default text;
}

declare module '@activepieces/piece-hunter' {
  export const hunter: { actions(): Record<string, unknown> };
}
