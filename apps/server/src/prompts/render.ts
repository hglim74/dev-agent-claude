// 08 5절: 템플릿은 `{{변수}}`만 치환한다. 치환 값 안의 `{{`는 다시 해석하지 않는다(한 번에 훑어 바꾼다).

export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    const v = vars[name];
    if (v === undefined) throw new Error(`템플릿 변수가 없습니다: ${name}`);
    return String(v);
  });
}
