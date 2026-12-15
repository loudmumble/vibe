import type { ToolDefinition } from '../types';
import { readFileTool } from './read';
import { writeFileTool } from './write';
import { editFileTool } from './edit';
import { bashTool } from './bash';
import { searchCodeTool } from './search';
import { globTool } from './glob';
import { listDirTool } from './list-dir';
import { binaryAnalyzeTool } from './binary-analyze';
import { gitTools } from './git';
import { decompileTool } from './decompile';
import { monaTools } from './mona';
import { semanticSearchTool } from './semantic-search';
import {
  browserNavigate,
  browserScreenshot,
  browserInspect,
  browserClick,
  browserType,
} from './browser';
import { computerUseTool } from './computer-use';
import { delegateTool, resumeSubagentTool } from './delegate';
import { youtubeTranscriptTool } from './youtube-transcript';
import { taskCompleteTool } from './task-complete';
import { updateTaskListTool } from './task-list';
import { graphifyQueryTool, graphifyPathTool, graphifyExplainTool, graphifyTools } from './graphify-tools';
import { emailListTool, emailReadTool, emailSendTool, emailTools } from './email-tools';
import { calendarListTool, calendarCreateTool, calendarDeleteTool, calendarTools } from './calendar-tools';
import { wikiTools } from './wiki';
import { toolSearchTool, setToolSearchCatalogProvider } from './tool-search';
import { getDiagnosticsTool, findReferencesTool, goToDefinitionTool, codeIntelligenceTools } from './code-intelligence';
import {
  callgraphAnalyzeTool,
  hexInspectTool,
  ropGadgetsTool,
  heapAnalyzeTool,
  gdbRunTool,
  reverseEngineeringTools,
} from './reverse-engineering';
import {
  processStartTool,
  processOutputTool,
  processInputTool,
  processStopTool,
  processListTool,
  processManageTools,
} from './process-manage';
import {
  readSkillResourceTool,
  setSkillResourceRegistryProvider,
  bindSkillRegistryForRun,
  unbindSkillRegistryForRun,
} from './skill-resources';
import {
  icmInstallToolsTool,
  icmValidateTool,
  icmStageCheckTool,
  icmInstantiateTemplateTool,
  icmTools,
} from './icm-tools';
import {
  runFreshReviewTool,
  writeHandoffDocTool,
  landSideBranchPrTool,
  workflowTools,
  setFreshReviewProviderRegistry,
  beginLandAuthorization,
  endLandAuthorization,
} from './workflow-tools';
import {
  comfyuiListModelsTool,
  comfyuiGenerateImageTool,
  comfyuiGenerateVideoTool,
  comfyuiRunWorkflowTool,
  mediaProbeTool,
  mediaEditVideoTool,
  mediaTools,
} from './media-tools';
export { createSecurityTools } from './security';
export { wikiTools } from './wiki';

export {
  readFileTool,
  writeFileTool,
  editFileTool,
  bashTool,
  searchCodeTool,
  globTool,
  listDirTool,
  binaryAnalyzeTool,
  gitTools,
  decompileTool,
  monaTools,
  callgraphAnalyzeTool,
  hexInspectTool,
  ropGadgetsTool,
  heapAnalyzeTool,
  gdbRunTool,
  reverseEngineeringTools,
  processStartTool,
  processOutputTool,
  processInputTool,
  processStopTool,
  processListTool,
  processManageTools,
  semanticSearchTool,
  browserNavigate,
  browserScreenshot,
  browserInspect,
  browserClick,
  browserType,
  computerUseTool,
  delegateTool,
  resumeSubagentTool,
  youtubeTranscriptTool,
  taskCompleteTool,
  updateTaskListTool,
  toolSearchTool,
  getDiagnosticsTool,
  findReferencesTool,
  goToDefinitionTool,
  codeIntelligenceTools,
  readSkillResourceTool,
  setSkillResourceRegistryProvider,
  bindSkillRegistryForRun,
  unbindSkillRegistryForRun,
  icmInstallToolsTool,
  icmValidateTool,
  icmStageCheckTool,
  icmInstantiateTemplateTool,
  icmTools,
  runFreshReviewTool,
  writeHandoffDocTool,
  landSideBranchPrTool,
  workflowTools,
  setFreshReviewProviderRegistry,
  beginLandAuthorization,
  endLandAuthorization,
  comfyuiListModelsTool,
  comfyuiGenerateImageTool,
  comfyuiGenerateVideoTool,
  comfyuiRunWorkflowTool,
  mediaProbeTool,
  mediaEditVideoTool,
  mediaTools,
};

export const builtinTools: ToolDefinition[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  bashTool,
  ...processManageTools,
  searchCodeTool,
  globTool,
  listDirTool,
  binaryAnalyzeTool,
  ...gitTools,
  decompileTool,
  ...monaTools,
  ...reverseEngineeringTools,
  semanticSearchTool,
  browserNavigate,
  browserScreenshot,
  browserInspect,
  browserClick,
  browserType,
  computerUseTool,
  delegateTool,
  resumeSubagentTool,
  youtubeTranscriptTool,
  taskCompleteTool,
  updateTaskListTool,
  toolSearchTool,
  ...codeIntelligenceTools,
  readSkillResourceTool,
  ...icmTools,
  ...workflowTools,
  ...mediaTools,
  graphifyQueryTool,
  graphifyPathTool,
  graphifyExplainTool,
  emailListTool,
  emailReadTool,
  emailSendTool,
  calendarListTool,
  calendarCreateTool,
  calendarDeleteTool,
  ...wikiTools,
];

setToolSearchCatalogProvider(() => builtinTools);
