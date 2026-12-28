export type IconName =
  | 'pipeline'
  | 'universe'
  | 'projects'
  | 'board'
  | 'inbox'
  | 'search'
  | 'arrow'
  | 'back'
  | 'plus'
  | 'minus'
  | 'focus'
  | 'history'
  | 'spark'
  | 'export'
  | 'refresh'
  | 'close'
  | 'sun'
  | 'moon'
  | 'bell';

const paths: Record<IconName, string> = {
  pipeline: 'M2 9h5v6H2Z M17 9h5v6h-5Z M7 12h10 M19.5 9V4H4.5v5 M12 12v8h6',
  universe: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z M21 3C17-1-1 17 3 21S25 7 21 3Z M3 3c4-4 22 14 18 18S-1 7 3 3Z',
  projects: 'M3 7h7l2 2h9v11H3Z M3 7V4h7l2 3',
  board: 'M3 4h18v16H3Z M9 4v16 M15 4v16 M5 8h2 M11 8h2 M17 8h2 M5 12h2 M11 12h2 M17 16h2',
  inbox: 'M3 5h18v14H3Z M3 13h5l2 3h4l2-3h5',
  search: 'M10.5 3a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15Z M16 16l5 5',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
  back: 'M19 12H5 M11 6l-6 6 6 6',
  plus: 'M12 5v14 M5 12h14',
  minus: 'M5 12h14',
  focus: 'M8 3H3v5 M16 3h5v5 M21 16v5h-5 M8 21H3v-5 M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  history: 'M3 11a9 9 0 1 1 3 8 M3 4v7h7 M12 7v5l3 2',
  spark: 'M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5Z',
  export: 'M12 3v12 M7 8l5-5 5 5 M4 14v7h16v-7',
  refresh: 'M20 8a8 8 0 0 0-14-3L3 8 M3 3v5h5 M4 16a8 8 0 0 0 14 3l3-3 M21 21v-5h-5',
  close: 'M5 5l14 14 M19 5L5 19',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M12 2v2 M12 20v2 M4.93 4.93l1.41 1.41 M17.66 17.66l1.41 1.41 M2 12h2 M20 12h2 M4.93 19.07l1.41-1.41 M17.66 6.34l1.41-1.41',
  moon: 'M20.35 15.35A8.5 8.5 0 1 1 8.65 3.65 6.8 6.8 0 0 0 20.35 15.35Z',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9 M13.73 21a2 2 0 0 1-3.46 0',
};

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
