// 14 7.1절: 백업 대상·manifest·보관 규칙의 공통 타입.

export type BackupKind = 'db' | 'attachments' | 'artifacts';

export interface ManifestFile {
  /** 스냅샷 폴더 기준 상대 경로 */
  path: string;
  size: number;
  sha256: string;
}

export interface Manifest {
  kind: BackupKind;
  /** UTC ISO 시각 */
  createdAt: string;
  serverVersion: string;
  /** 적용된 마이그레이션 개수(복구 때 코드와 비교) */
  migrationCount: number;
  files: ManifestFile[];
}

export interface BackupEntry {
  kind: BackupKind;
  name: string;
  dir: string;
  createdAt: number;
  sizeBytes: number;
}

export const MANIFEST_NAME = 'manifest.json';
export const DB_FILE_NAME = 'devserver.sqlite';

/** 14 7.1절 보관 규칙 */
export const RETENTION = {
  db: { recent: 8, daily: 14, weekly: 8 },
  attachments: { recent: 0, daily: 14, weekly: 8 },
  /** 원본과 같은 파일을 담은 사본 1벌 */
  artifacts: { recent: 1, daily: 0, weekly: 0 },
  bundles: { recent: 7, daily: 0, weekly: 0 },
} as const;

export interface RetentionRule {
  recent: number;
  daily: number;
  weekly: number;
}
