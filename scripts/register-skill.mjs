import { globalPackageDir, installSkills } from '../lib/skill-install.js';

try {
  const pkg = await globalPackageDir();
  if (pkg) {
    const result = await installSkills(undefined, pkg);
    if (result.registrations.some(item => item.status === 'conflict')) {
      console.warn('保留了已有的同名 Skill。运行 appstore-connect-cli skills install 查看冲突位置。');
    }
  }
} catch {
  console.warn('Skill 自动注册未完成，可运行 appstore-connect-cli skills install 查看详情并补装。');
}
