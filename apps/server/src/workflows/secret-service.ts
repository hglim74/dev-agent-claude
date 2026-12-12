import {
  PROJECT_SECRET_NAMES,
  SECRET_MAX_BYTES,
  type ProjectSecretName,
  type SecretStorage,
} from '@devserver/shared';
import {
  decryptSecretToString,
  encryptSecret,
  type Masker,
  type ServerEnv,
} from '../config/index.js';
import {
  appendAudit,
  deleteProjectSecretRef,
  getProjectSecretRef,
  listGlobalSecretRefs,
  listProjectSecretRefs,
  projectSecretId,
  putProjectDbSecret,
  type ProjectRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { svcError } from './errors.js';

// 12 4.4절·11 SEC-28·31(FR-PRJ-5): 비밀정보 등록·삭제·목록. 응답에 원문을 담지 않는다.

const KEY_VERSION = 1;

export interface SecretStatus {
  name: string;
  configured: boolean;
  storage: SecretStorage | null;
  /** 인증서 지문(배포 단계가 채운다). 지금은 항상 null */
  certSha256: string | null;
  updatedAt: number | null;
}

export interface SecretActor {
  userId: string | null;
  ip: string | null;
}

/** `server.env`가 관리하는 전역 비밀(웹에서 바꾸지 않는다) */
const GLOBAL_ENV_SECRETS: { name: string; env: keyof ServerEnv; storage: SecretStorage }[] = [
  { name: 'SLACK_BOT_TOKEN', env: 'SLACK_BOT_TOKEN', storage: 'env' },
  { name: 'SLACK_WEBHOOK_URL', env: 'SLACK_WEBHOOK_URL', storage: 'env' },
  { name: 'VAPID_PRIVATE_KEY', env: 'VAPID_PRIVATE_KEY', storage: 'env' },
  { name: 'PLAY_SERVICE_ACCOUNT_FILE', env: 'PLAY_SERVICE_ACCOUNT_FILE', storage: 'file' },
];

export interface SecretServiceOptions {
  repo: RepoDeps;
  masterKey: Buffer;
  env: Partial<ServerEnv>;
  masker?: Masker;
}

export class SecretService {
  constructor(private readonly o: SecretServiceOptions) {}

  listGlobal(): SecretStatus[] {
    const rows = new Map(listGlobalSecretRefs(this.o.repo).map((r) => [r.name, r]));
    return GLOBAL_ENV_SECRETS.map((s) => {
      const configured = Boolean(this.o.env[s.env]);
      return {
        name: s.name,
        configured,
        storage: configured ? s.storage : (rows.get(s.name)?.storage ?? null),
        certSha256: null,
        updatedAt: rows.get(s.name)?.updatedAt ?? null,
      };
    });
  }

  private envManaged(name: string): boolean {
    return name === 'play_service_account' && Boolean(this.o.env.PLAY_SERVICE_ACCOUNT_FILE);
  }

  listProject(project: ProjectRow): SecretStatus[] {
    const rows = new Map(listProjectSecretRefs(this.o.repo, project.id).map((r) => [r.name, r]));
    return PROJECT_SECRET_NAMES.map((name) => {
      const row = rows.get(name);
      if (!row && this.envManaged(name)) {
        return {
          name,
          configured: true,
          storage: 'file' as const,
          certSha256: null,
          updatedAt: null,
        };
      }
      return {
        name,
        configured: row !== undefined,
        storage: row?.storage ?? null,
        certSha256: null,
        updatedAt: row?.updatedAt ?? null,
      };
    });
  }

  assertName(name: string): ProjectSecretName {
    if (!(PROJECT_SECRET_NAMES as readonly string[]).includes(name)) {
      throw svcError('not_found', '알 수 없는 비밀정보 이름입니다.');
    }
    return name as ProjectSecretName;
  }

  /** `value`(문자열) 또는 파일(바이트). 이름별 형식을 검사한다(`invalid_secret_file`). */
  put(project: ProjectRow, nameRaw: string, input: Buffer | string, actor: SecretActor): void {
    const name = this.assertName(nameRaw);
    const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    if (data.length === 0 || data.length > SECRET_MAX_BYTES) {
      throw svcError('invalid_secret_file', '비밀정보는 1바이트 이상 1MB 이하여야 합니다.');
    }
    this.validateContent(name, data);
    const id = projectSecretId(this.o.repo, project.id, name);
    const enc = encryptSecret(
      this.o.masterKey,
      { id, name, projectId: project.id, keyVersion: KEY_VERSION },
      data,
    );
    putProjectDbSecret(this.o.repo, {
      id,
      projectId: project.id,
      name,
      ciphertext: enc.ciphertext,
      nonce: enc.nonce,
      keyVersion: enc.keyVersion,
    });
    // SEC-32: 새로 저장한 값이 로그·SSE에 나오지 않도록 마스커에 등록한다(텍스트 값만).
    if (name !== 'android_keystore') this.o.masker?.addSecret(data.toString('utf8'));
    appendAudit(this.o.repo, {
      actorType: 'admin',
      actorId: actor.userId,
      action: 'secret.put',
      targetType: 'secret',
      targetId: `${project.id}:${name}`,
      projectId: project.id,
      after: { name, bytes: data.length },
      result: 'success',
      ip: actor.ip,
    });
  }

  private validateContent(name: ProjectSecretName, data: Buffer): void {
    if (name === 'play_service_account') {
      try {
        const j = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        if (typeof j.client_email !== 'string' || typeof j.private_key !== 'string')
          throw new Error();
      } catch {
        throw svcError(
          'invalid_secret_file',
          '서비스 계정 JSON(client_email, private_key 포함)이 아닙니다.',
        );
      }
    } else if (name === 'android_keystore') {
      // JKS(0xFEEDFEED) 또는 PKCS#12(ASN.1 SEQUENCE 0x30)
      const jks = data.length >= 4 && data.readUInt32BE(0) === 0xfeedfeed;
      if (!jks && data[0] !== 0x30) {
        throw svcError('invalid_secret_file', '키스토어(JKS 또는 PKCS#12) 파일이 아닙니다.');
      }
    } else if (data.toString('utf8').trim() === '') {
      throw svcError('invalid_secret_file', '빈 값은 저장할 수 없습니다.');
    }
  }

  delete(project: ProjectRow, nameRaw: string, actor: SecretActor): void {
    const name = this.assertName(nameRaw);
    if (!getProjectSecretRef(this.o.repo, project.id, name) && this.envManaged(name)) {
      throw svcError(
        'secret_managed_by_env',
        '이 값은 server.env가 관리합니다. 웹에서 지울 수 없습니다.',
      );
    }
    deleteProjectSecretRef(this.o.repo, project.id, name);
    appendAudit(this.o.repo, {
      actorType: 'admin',
      actorId: actor.userId,
      action: 'secret.delete',
      targetType: 'secret',
      targetId: `${project.id}:${name}`,
      projectId: project.id,
      after: { name },
      result: 'success',
      ip: actor.ip,
    });
  }

  /** 내부 사용(배포·서명 단계): 복호화한 값. 응답이나 로그에 쓰지 않는다. */
  reveal(project: ProjectRow, nameRaw: string): string | null {
    const name = this.assertName(nameRaw);
    const row = getProjectSecretRef(this.o.repo, project.id, name);
    if (!row || row.ciphertext === null || row.nonce === null || row.keyVersion === null)
      return null;
    return decryptSecretToString(
      this.o.masterKey,
      { id: row.id, name, projectId: project.id, keyVersion: row.keyVersion },
      { ciphertext: row.ciphertext, nonce: row.nonce },
    );
  }
}
