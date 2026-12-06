import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const workflow = Bun.YAML.parse(readFileSync(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8')) as any;
const testGateScript = workflow.jobs.test.steps.find((step: any) => step.name === 'Require all planned jobs to succeed').run;
const proofGateScript = workflow.jobs.proof.steps.find((step: any) => step.name === 'Require all planned validation jobs to succeed').run;
async function accepted(script: string, needs: object): Promise<boolean> {
  const child = Bun.spawn(['bash','-c',script], { env: { ...process.env, NEEDS: JSON.stringify(needs) }, stdout: 'ignore', stderr: 'pipe' });
  const [status] = await Promise.all([child.exited,new Response(child.stderr).text()]); return status === 0;
}
test('CI summary rejects failed, cancelled and unexpectedly skipped tasks', async () => {
  const complete = { plan: { result:'success', outputs: { mode:'full',integration:'3' } }, build:{result:'success'},integration:{result:'success'} };
  expect(await accepted(testGateScript, complete)).toBe(true);
  for (const job of ['plan','build','integration']) for (const result of ['failure','cancelled','skipped']) {
    const needs=structuredClone(complete); (needs as any)[job].result=result;
    expect(await accepted(testGateScript, needs)).toBe(false);
  }
  expect(await accepted(testGateScript, { plan:{result:'success',outputs:{mode:'none',integration:'0'}},build:{result:'skipped'},integration:{result:'skipped'} })).toBe(true);
  expect(await accepted(testGateScript, { plan:{result:'success',outputs:{mode:'affected',integration:'0'}},build:{result:'success'},integration:{result:'skipped'} })).toBe(true);
});
test('CI proof gate requires docker build on code changes and skipped docker on doc-only changes', async () => {
  const complete = { plan: { result:'success', outputs: { mode:'full' } }, test:{result:'success'}, docker:{result:'success'} };
  expect(await accepted(proofGateScript, complete)).toBe(true);
  expect(await accepted(proofGateScript, { plan:{result:'success',outputs:{mode:'affected'}},test:{result:'success'},docker:{result:'success'} })).toBe(true);
  for (const job of ['plan','test','docker']) for (const result of ['failure','cancelled','skipped']) {
    const needs=structuredClone(complete); (needs as any)[job].result=result;
    expect(await accepted(proofGateScript, needs)).toBe(false);
  }
  expect(await accepted(proofGateScript, { plan:{result:'success',outputs:{mode:'none'}},test:{result:'success'},docker:{result:'skipped'} })).toBe(true);
  expect(await accepted(proofGateScript, { plan:{result:'success',outputs:{mode:'none'}},test:{result:'success'},docker:{result:'success'} })).toBe(false);
});
test('Release downstream publish jobs guard against transitive skipped full-tests', () => {
  const releaseWorkflow = Bun.YAML.parse(readFileSync(new URL('../../../../.github/workflows/release.yml', import.meta.url), 'utf8')) as any;
  for (const jobName of ['publish-docker', 'publish-binaries']) {
    const job = releaseWorkflow.jobs[jobName];
    expect(job.needs).toBe('release');
    expect(job.if).toContain('always()');
    expect(job.if).toContain('!cancelled()');
    expect(job.if).toContain("needs.release.result == 'success'");
    expect(job.if).toContain("needs.release.outputs.published == 'true'");
  }
});
