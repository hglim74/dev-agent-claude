import fs from 'node:fs';
import type { ToolRunner } from '../../adapters/deploy/tool-runner.js';

// 10 5.2절: 산출물 검사 AC-1~4(AC-5는 worktree 추적 파일 검사라 `build.ts`).
// 어떤 검사가 실패했는지 ID와 사람이 읽는 메시지로 돌려준다. 첫 실패에서 멈추지 않고 가능한 만큼 모두 본다.

export interface InspectInput {
  artifactPath: string;
  /** 빌드 시작 시각(ms). 파일 수정 시각이 이보다 늦어야 한다. */
  buildStartedAtMs: number;
  expectedPackageName: string;
  expectedVersionName: string;
  expectedVersionCode: number;
  /** 등록한 업로드 키 인증서 SHA-256(콜론 유무·대소문자 무관). 없으면 일치 검사는 건너뛰고 경고만. */
  expectedCertSha256: string | null;
  /** `server.env`의 `BUNDLETOOL_JAR` */
  bundletoolJar: string;
  /** 표시용 상대 경로 */
  displayPath?: string;
}

export interface InspectFinding {
  id: 'AC-1' | 'AC-2' | 'AC-3' | 'AC-4';
  message: string;
}

export interface InspectResult {
  ok: boolean;
  failures: InspectFinding[];
  warnings: string[];
  /** 읽은 사실(승인 요청에 쓴다) */
  facts: {
    sizeBytes: number | null;
    certSha256: string | null;
    packageName: string | null;
    versionCode: number | null;
    versionName: string | null;
  };
}

export function normalizeFingerprint(v: string): string {
  return v.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

/** `keytool -printcert -jarfile` 출력에서 SHA-256 지문을 뽑는다. */
export function parseCertSha256(out: string): string | null {
  const m = /SHA-?256:\s*([0-9A-Fa-f:]{64,95})/.exec(out);
  return m ? normalizeFingerprint(m[1] as string) : null;
}

export function isDebugCert(out: string): boolean {
  return /CN=Android Debug/i.test(out);
}

/** `bundletool dump manifest` 출력(XML)에서 앱 ID·버전을 읽는다. */
export function parseManifest(xml: string): {
  packageName: string | null;
  versionCode: number | null;
  versionName: string | null;
} {
  const pkg = /\bpackage="([^"]*)"/.exec(xml);
  const code = /android:versionCode="(\d+)"/.exec(xml);
  const name = /android:versionName="([^"]*)"/.exec(xml);
  return {
    packageName: pkg ? (pkg[1] as string) : null,
    versionCode: code ? Number(code[1]) : null,
    versionName: name ? (name[1] as string) : null,
  };
}

export async function inspectAndroidBundle(
  input: InspectInput,
  tools: ToolRunner,
): Promise<InspectResult> {
  const failures: InspectFinding[] = [];
  const warnings: string[] = [];
  const facts: InspectResult['facts'] = {
    sizeBytes: null,
    certSha256: null,
    packageName: null,
    versionCode: null,
    versionName: null,
  };
  const shown = input.displayPath ?? input.artifactPath;

  // AC-1
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(input.artifactPath);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    failures.push({ id: 'AC-1', message: `산출물이 없습니다: ${shown}` });
    return { ok: false, failures, warnings, facts };
  }
  facts.sizeBytes = st.size;
  if (st.size < 1) failures.push({ id: 'AC-1', message: `산출물이 비어 있습니다: ${shown}` });
  else if (st.mtimeMs < input.buildStartedAtMs)
    failures.push({
      id: 'AC-1',
      message: `산출물이 이번 빌드의 결과가 아닙니다(수정 시각이 빌드 시작보다 이전): ${shown}`,
    });

  // AC-2
  const verify = await tools.run('jarsigner', ['-verify', input.artifactPath]);
  if (verify.code !== 0 || !/jar verified/i.test(verify.stdout + verify.stderr)) {
    failures.push({ id: 'AC-2', message: '서명되어 있지 않거나 서명 검증에 실패했습니다' });
  } else {
    const cert = await tools.run('keytool', ['-printcert', '-jarfile', input.artifactPath]);
    const certOut = cert.stdout + cert.stderr;
    if (cert.code !== 0) {
      failures.push({ id: 'AC-2', message: '서명 인증서를 읽지 못했습니다' });
    } else if (isDebugCert(certOut)) {
      failures.push({ id: 'AC-2', message: '디버그 키로 서명되었습니다' });
    } else {
      facts.certSha256 = parseCertSha256(certOut);
      if (!facts.certSha256) {
        failures.push({ id: 'AC-2', message: '인증서 SHA-256 지문을 읽지 못했습니다' });
      } else if (input.expectedCertSha256) {
        if (facts.certSha256 !== normalizeFingerprint(input.expectedCertSha256)) {
          failures.push({
            id: 'AC-2',
            message: '인증서 SHA-256이 등록한 업로드 키와 다릅니다',
          });
        }
      } else {
        warnings.push('등록한 업로드 키 지문이 없어 인증서 일치를 확인하지 못했습니다');
      }
    }
  }

  // AC-3·4
  const dump = await tools.run('java', [
    '-jar',
    input.bundletoolJar,
    'dump',
    'manifest',
    `--bundle=${input.artifactPath}`,
  ]);
  if (dump.code !== 0) {
    failures.push({ id: 'AC-3', message: 'bundletool로 매니페스트를 읽지 못했습니다' });
  } else {
    const m = parseManifest(dump.stdout);
    facts.packageName = m.packageName;
    facts.versionCode = m.versionCode;
    facts.versionName = m.versionName;
    if (m.packageName !== input.expectedPackageName) {
      failures.push({
        id: 'AC-3',
        message: `앱 ID 불일치: ${m.packageName ?? '(없음)'}`,
      });
    }
    if (m.versionCode !== input.expectedVersionCode) {
      failures.push({
        id: 'AC-4',
        message: `versionCode ${m.versionCode ?? '(없음)'}, 요청 ${input.expectedVersionCode}`,
      });
    }
    if (m.versionName !== input.expectedVersionName) {
      failures.push({
        id: 'AC-4',
        message: `versionName ${m.versionName ?? '(없음)'}, 요청 ${input.expectedVersionName}`,
      });
    }
  }
  return { ok: failures.length === 0, failures, warnings, facts };
}
