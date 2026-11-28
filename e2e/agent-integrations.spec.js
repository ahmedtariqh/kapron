import {expect,test} from '@playwright/test';

test('shows enabled integrations and imports a portable skill for review',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Integrations',exact:true}).click();
  await expect(page.getByRole('checkbox',{name:'Load matching built-in skills'})).toBeChecked();
  await expect(page.getByRole('checkbox',{name:'Consult the council on eligible chat requests'})).toBeChecked();
  await expect(page.getByRole('heading',{name:'Mem0 memory'})).toBeVisible();

  await page.getByRole('button',{name:'Skills',exact:true}).click();
  await expect(page.getByText('Built-in skills · Enabled')).toBeVisible();
  await page.getByRole('button',{name:'Import skill'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Package file').setInputFiles({name:'SKILL.md',mimeType:'text/markdown',
    buffer:Buffer.from('---\nname: meeting-notes\ndescription: Summarize a meeting.\n---\nCapture decisions and owners.\n')});
  await expect(dialog.getByText('meeting-notes')).toBeVisible();
  await dialog.getByRole('button',{name:'Review and edit'}).click();
  await expect(dialog.getByLabel('Instructions')).toHaveValue('Capture decisions and owners.');
});
