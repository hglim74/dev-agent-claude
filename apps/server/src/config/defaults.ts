import path from 'node:path';
import { PERSONA_IDS, type ProjectStack } from '@devserver/shared';

// 03 7.2절 기본값, 7.3절 스택별 명령 기본값. 02 9.1절 1계층(코드 내장 기본값).

export interface DefaultsContext {
  /** server.env의 DATA_ROOT */
  dataRoot: string;
  /** 홈 폴더(기본 `projectsRoot`·`allowedRoots`의 부모) */
  homeDir: string;
}

export type SettingValues = Record<string, unknown>;

export function defaultProjectsRoot(homeDir: string): string {
  return path.join(homeDir, 'project');
}

/** 설정 키 전체의 코드 내장 기본값. "없음"은 null. */
export function buildDefaults(ctx: DefaultsContext): SettingValues {
  const projectsRoot = defaultProjectsRoot(ctx.homeDir);
  const personas: SettingValues = {};
  for (const id of PERSONA_IDS) personas[`personas.${id}.instructions`] = '';
  return {
    model: null,
    planModel: null,
    fallbackModel: null,
    permissionStrategy: 'bypass',
    allowedTools: ['Bash', 'Read', 'Edit', 'Write'],
    'maxTurns.plan': 60,
    'maxTurns.step': 25,
    'maxTurns.spec': 30,
    maxBudgetUsd: null,
    maxRetries: 2,
    'maxSteps.impl': 30,
    'maxSteps.spec': 20,
    maxLimitWaits: 24,
    onConflict: 'ask',
    specCrossCheck: true,
    specOptimize: true,
    setupCommand: '',
    verifyCommand: '',
    testCommand: '',
    buildCommand: '',
    commandTimeoutMinutes: 30,
    worktreeCopyFiles: [],
    'git.defaultBranch': 'main',
    'git.mergeMode': 'direct',
    'notify.webPush': true,
    'notify.slack': false,
    'notify.slackChannel': null,
    'deploy.target': 'none',
    'deploy.packageName': null,
    'deploy.track': 'internal',
    'deploy.buildCommand': '',
    'deploy.artifactPath': '',
    'deploy.versionFile': '',
    maxConcurrentRuns: 2,
    maxConcurrentBuilds: 1,
    projectsRoot,
    allowedRoots: [projectsRoot],
    worktreeRoot: path.join(ctx.dataRoot, 'worktrees'),
    'logs.runRetentionDays': 90,
    'logs.serverRetentionDays': 30,
    'logs.maxTotalGb': 10,
    'backup.dir': path.join(ctx.dataRoot, 'backups'),
    'backup.externalDir': null,
    exclusiveTests: false,
    'resources.memory.assignGiB': 3.0,
    'resources.memory.pauseGiB': 1.5,
    'resources.memory.emergencyGiB': 0.75,
    'resources.memory.resumeGiB': 4.0,
    'resources.load.assign': 0.75,
    'resources.load.pause': 1.5,
    'resources.load.resume': 0.6,
    'resources.disk.assignGb': 5,
    'resources.disk.pauseGb': 2,
    'resources.disk.resumeGb': 6,
    ...personas,
    'cleanup.startGb': 15,
    'cleanup.targetGb': 20,
    'cleanup.autoDelete': true,
    'cleanup.excludePaths': [],
    'selfHeal.enabled': true,
    'selfHeal.autoApply': true,
    'selfHeal.maxTicketsPerHour': 3,
    'selfHeal.maxTicketsPerDay': 10,
  };
}

/** 7.3절: 프로젝트 생성 경로(온보딩 제안·import 입력란 채움)에서 쓰는 스택별 명령. */
export const STACK_COMMAND_KEYS = [
  'setupCommand',
  'verifyCommand',
  'testCommand',
  'buildCommand',
  'deploy.buildCommand',
  'deploy.artifactPath',
  'deploy.versionFile',
] as const;
export type StackCommandKey = (typeof STACK_COMMAND_KEYS)[number];

const EMPTY: Record<StackCommandKey, string> = {
  setupCommand: '',
  verifyCommand: '',
  testCommand: '',
  buildCommand: '',
  'deploy.buildCommand': '',
  'deploy.artifactPath': '',
  'deploy.versionFile': '',
};

export const STACK_COMMAND_DEFAULTS: Record<ProjectStack, Record<StackCommandKey, string>> = {
  flutter: {
    setupCommand: 'flutter pub get',
    verifyCommand: 'flutter analyze',
    testCommand: 'flutter test',
    buildCommand: 'flutter build apk --debug',
    'deploy.buildCommand': 'flutter build appbundle --release',
    'deploy.artifactPath': 'build/app/outputs/bundle/release/app-release.aab',
    'deploy.versionFile': 'pubspec.yaml',
  },
  android: {
    setupCommand: '',
    verifyCommand: './gradlew lint',
    testCommand: './gradlew test',
    buildCommand: './gradlew assembleDebug',
    'deploy.buildCommand': './gradlew bundleRelease',
    'deploy.artifactPath': 'app/build/outputs/bundle/release/app-release.aab',
    // 없으면 `app/build.gradle`(호출자가 파일 존재로 대체)
    'deploy.versionFile': 'app/build.gradle.kts',
  },
  node: {
    setupCommand: 'npm ci',
    verifyCommand: 'npm run lint',
    testCommand: 'npm test',
    buildCommand: 'npm run build',
    'deploy.buildCommand': '',
    'deploy.artifactPath': '',
    'deploy.versionFile': 'package.json',
  },
  other: { ...EMPTY },
};

export function stackCommandDefaults(stack: ProjectStack): Record<StackCommandKey, string> {
  return { ...STACK_COMMAND_DEFAULTS[stack] };
}
