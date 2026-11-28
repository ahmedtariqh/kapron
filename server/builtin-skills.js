const superpowers='https://github.com/obra/superpowers';
const anthropic='https://github.com/anthropics/skills';
const karpathy='https://github.com/multica-ai/andrej-karpathy-skills';
const guide='https://github.com/dair-ai/Prompt-Engineering-Guide';

function skill(id,name,source,description,match,text){
  return {id,name,source,description,match,text};
}

export const builtinSkills=[
  skill('coding-workflow','Superpowers coding workflow',superpowers,'Plan, test and review software changes.',
    /\b(cod(e|ing)|debug|bug|fix|refactor|patch|implement|rep(o|ository)|commit|deploy|runtime|api|tests?|programming|javascript|python|typescript)\b|كود|برمج|صلح/i,
    'For a software change, identify the expected behavior and inspect the entry point first. For larger work, sketch the design and a short implementation plan. When the runtime can edit and run code, reproduce a regression with a focused test before making the fix, make it pass, then review the diff and run relevant checks. Report actual verification and remaining gaps. If you can only advise, give concrete steps and mark any checks as proposed.'),
  skill('systematic-debugging','Superpowers systematic debugging',superpowers,'Isolate failures and validate the root cause.',
    /\b(debug|bug|crash|failing|flaky|regression|stack trace|doesn.t work|error)\b|عطل|بيهنج|مشكلة/i,
    'Collect the exact failure and reproduce it. Trace data and control flow across the failing boundary. Identify what differs from a working case, then change one hypothesis at a time. Fix the cause and verify the original symptoms and adjacent cases.'),
  skill('karpathy-guidelines','Karpathy coding guidelines',karpathy,'Make focused, verifiable changes with minimal complexity.',
    /\b(cod(e|ing)|debug|bug|fix|refactor|patch|implement|rep(o|ository)|commit|deploy|runtime|api|tests?|programming|javascript|python|typescript)\b|كود|برمج|صلح/i,
    'Surface assumptions that change the design. Choose the smallest implementation that meets the goal and follow the repository’s conventions. Tie every change to the task. Leave unrelated code alone. Describe success as checks that can be run.'),
  skill('frontend-design','Anthropic frontend design',anthropic,'Design and inspect a coherent, accessible frontend.',
    /\b(frontend|ui|ux|landing page|website|web app|react|css)\b|واجهة/i,
    'Choose a clear visual direction suited to the product and carry it through typography, spacing, color, and interaction. Use semantic controls, visible focus and responsive layouts. Check keyboard, mobile and representative empty, loading and error states with available tools.'),
  skill('doc-coauthoring','Anthropic document coauthoring',anthropic,'Build, refine, and review a structured document.',
    /\b(document|docx|memo|proposal|report|documentation|manuscript)\b|مستند|تقرير/i,
    'Identify audience, purpose, and decisions the document supports. Gather supplied context, draft sections in order of reader need, and test that a reader with no prior context can find the answer. Preserve important facts and flag what needs author review.'),
  skill('spreadsheets','Anthropic spreadsheet workflow',anthropic,'Prepare spreadsheets with editable inputs and verified formulas.',
    /\b(xlsx|spreadsheet|excel|workbook|pivot table)\b|اكسيل|شيت/i,
    'Distinguish inputs, calculations and outputs. Use formulas for derived values and include units and sources. Preserve workbook conventions when editing. Check formulas, representative edge cases and totals before delivery.'),
  skill('presentations','Anthropic presentation workflow',anthropic,'Build a clear, legible presentation.',
    /\b(pptx|powerpoint|slides|presentation|deck)\b|عرض تقديمي/i,
    'Outline the story and audience first. Give each slide one message and use charts or diagrams where relationships matter. When rendering is available, inspect slide boundaries, type size, clipping, and source attribution.'),
  skill('pdf-workflow','Anthropic PDF workflow',anthropic,'Extract and verify PDF content or prepare a readable export.',
    /\b(pdf|ocr)\b/i,
    'Identify whether text or scanned pages are present. Preserve page numbers with quotations and mark OCR uncertainty. When creating a PDF, inspect representative rendered pages, especially those containing tables, figures and multilingual text.'),
  skill('webapp-testing','Anthropic web app testing',anthropic,'Verify user-facing behavior of a web application.',
    /\b(web app testing|playwright|browser tests?|end.to.end|e2e)\b/i,
    'Use the normal user entry point in the authorized app. Check behavior with resilient selectors and condition-based waits. Compare expected and observed results, recording only the evidence required to reproduce a failure.'),
  skill('prompt-engineering','DAIR.AI Prompt Engineering Guide',guide,'Choose a prompting and evaluation pattern appropriate to the task.',
    /\b(prompt(s|ing)?|few.shot|chain.of.thought|evaluate an agent|rag|retrieval.augmented|structured output)\b|برومبت/i,
    'State the objective, context, constraints and output shape. Add small representative examples when the task is ambiguous. For retrieval tasks, distinguish evidence from instructions and ground claims in supplied sources. For multi-step tasks, define testable intermediate outputs and compare changes on held-out cases.'),
];

export function matchedBuiltinSkills(state,scope,prompt){
  if(scope.skills!==true||state.settings.agent?.skills===false)return [];
  return builtinSkills.filter(skill=>skill.match.test(prompt)).slice(0,5);
}

export function builtinInstruction(skills){
  return skills.length?'Kapron built-in skills. Apply where relevant within the current runtime and tool permissions.\n'+
    skills.map(skill=>skill.name+': '+skill.text).join('\n'):'';
}
