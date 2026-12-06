import { AtlasTactic } from '../types';

export class ATLASMasteryEngine {
  private matrix: AtlasTactic[];

  constructor() {
    this.matrix = this.buildMatrix();
  }

  public getMatrix(): AtlasTactic[] {
    return this.matrix;
  }

  public getTechnique(techniqueId: string) {
    for (const tactic of this.matrix) {
      for (const tech of tactic.techniques) {
        if (tech.id === techniqueId) return tech;
        if (tech.subTechniques) {
          const sub = tech.subTechniques.find(s => s.id === techniqueId);
          if (sub) return sub;
        }
      }
    }
    return null;
  }

  private buildMatrix(): AtlasTactic[] {
    return [
      {
        id: 'AML.TA0000', name: 'AI Model Access',
        techniques: [
          { id: 'AML.T0040', name: 'AI Model Inference API Access' },
          { id: 'AML.T0047', name: 'AI-Enabled Product or Service' },
          { id: 'AML.T0041', name: 'Physical Environment Access' },
          { id: 'AML.T0044', name: 'Full AI Model Access' },
        ]
      },
      {
        id: 'AML.TA0001', name: 'AI Attack Staging',
        techniques: [
          { id: 'AML.T0005', name: 'Create Proxy AI Model', subTechniques: [
            { id: 'AML.T0005.000', name: 'Train Proxy via Gathered AI Artifacts' },
            { id: 'AML.T0005.001', name: 'Train Proxy via Replication' },
            { id: 'AML.T0005.002', name: 'Use Pre-Trained Model' },
          ]},
          { id: 'AML.T0018', name: 'Manipulate AI Model', subTechniques: [
            { id: 'AML.T0018.000', name: 'Poison AI Model' },
            { id: 'AML.T0018.001', name: 'Modify AI Model Architecture' },
            { id: 'AML.T0018.002', name: 'Embed Malware' },
          ]},
          { id: 'AML.T0042', name: 'Verify Attack' },
          { id: 'AML.T0043', name: 'Craft Adversarial Data', subTechniques: [
            { id: 'AML.T0043.000', name: 'White-Box Optimization' },
            { id: 'AML.T0043.001', name: 'Black-Box Optimization' },
            { id: 'AML.T0043.002', name: 'Black-Box Transfer' },
            { id: 'AML.T0043.003', name: 'Manual Modification' },
            { id: 'AML.T0043.004', name: 'Insert Backdoor Trigger' },
          ]},
          { id: 'AML.T0088', name: 'Generate Deepfakes' },
          { id: 'AML.T0102', name: 'Generate Malicious Commands' },
        ]
      },
      {
        id: 'AML.TA0002', name: 'Reconnaissance',
        techniques: [
          { id: 'AML.T0000', name: 'Search Open Technical Databases', subTechniques: [
            { id: 'AML.T0000.000', name: 'Journals and Conference Proceedings' },
            { id: 'AML.T0000.001', name: 'Pre-Print Repositories' },
            { id: 'AML.T0000.002', name: 'Technical Blogs' },
          ]},
          { id: 'AML.T0001', name: 'Search Open AI Vulnerability Analysis' },
          { id: 'AML.T0003', name: 'Search Victim-Owned Websites' },
          { id: 'AML.T0004', name: 'Search Application Repositories' },
          { id: 'AML.T0006', name: 'Active Scanning' },
          { id: 'AML.T0064', name: 'Gather RAG-Indexed Targets' },
          { id: 'AML.T0087', name: 'Gather Victim Identity Information' },
          { id: 'AML.T0095', name: 'Search Open Websites/Domains' },
        ]
      },
      {
        id: 'AML.TA0003', name: 'Resource Development',
        techniques: [
          { id: 'AML.T0002', name: 'Acquire Public AI Artifacts', subTechniques: [
            { id: 'AML.T0002.000', name: 'Datasets' },
            { id: 'AML.T0002.001', name: 'Models' },
          ]},
          { id: 'AML.T0008', name: 'Acquire Infrastructure', subTechniques: [
            { id: 'AML.T0008.000', name: 'AI Development Workspaces' },
            { id: 'AML.T0008.001', name: 'Consumer Hardware' },
            { id: 'AML.T0008.002', name: 'Domains' },
            { id: 'AML.T0008.003', name: 'Physical Countermeasures' },
            { id: 'AML.T0008.004', name: 'Serverless' },
          ]},
          { id: 'AML.T0016', name: 'Obtain Capabilities', subTechniques: [
            { id: 'AML.T0016.000', name: 'Adversarial AI Attack Implementations' },
            { id: 'AML.T0016.001', name: 'Software Tools' },
            { id: 'AML.T0016.002', name: 'Generative AI' },
          ]},
          { id: 'AML.T0017', name: 'Develop Capabilities', subTechniques: [
            { id: 'AML.T0017.000', name: 'Adversarial AI Attacks' },
          ]},
          { id: 'AML.T0019', name: 'Publish Poisoned Datasets' },
          { id: 'AML.T0020', name: 'Poison Training Data' },
          { id: 'AML.T0021', name: 'Establish Accounts' },
          { id: 'AML.T0058', name: 'Publish Poisoned Models' },
          { id: 'AML.T0060', name: 'Publish Hallucinated Entities' },
          { id: 'AML.T0065', name: 'LLM Prompt Crafting' },
          { id: 'AML.T0066', name: 'Retrieval Content Crafting' },
          { id: 'AML.T0079', name: 'Stage Capabilities' },
          { id: 'AML.T0104', name: 'Publish Poisoned AI Agent Tool' },
        ]
      },
      {
        id: 'AML.TA0012', name: 'Privilege Escalation',
        techniques: [
          { id: 'AML.T0012', name: 'Valid Accounts' },
          { id: 'AML.T0053', name: 'AI Agent Tool Invocation' },
          { id: 'AML.T0054', name: 'LLM Jailbreak' },
          { id: 'AML.T0105', name: 'Escape to Host' },
        ]
      },
      {
        id: 'AML.TA0007', name: 'Defense Evasion',
        techniques: [
          { id: 'AML.T0015', name: 'Evade AI Model' },
          { id: 'AML.T0054', name: 'LLM Jailbreak' },
          { id: 'AML.T0067', name: 'LLM Trusted Output Components Manipulation', subTechniques: [
            { id: 'AML.T0067.000', name: 'Citations' },
          ]},
          { id: 'AML.T0068', name: 'LLM Prompt Obfuscation' },
          { id: 'AML.T0071', name: 'False RAG Entry Injection' },
          { id: 'AML.T0073', name: 'Impersonation' },
          { id: 'AML.T0074', name: 'Masquerading' },
          { id: 'AML.T0076', name: 'Corrupt AI Model' },
          { id: 'AML.T0081', name: 'Modify AI Agent Configuration' },
          { id: 'AML.T0092', name: 'Manipulate User LLM Chat History' },
          { id: 'AML.T0094', name: 'Delay Execution of LLM Instructions' },
          { id: 'AML.T0097', name: 'Virtualization/Sandbox Evasion' },
          { id: 'AML.T0107', name: 'Exploitation for Defense Evasion' },
        ]
      },
      {
         id: 'AML.TA0010', name: 'Exfiltration',
         techniques: [
           { id: 'AML.T0024', name: 'Exfiltration via AI Inference API', subTechniques: [
             { id: 'AML.T0024.000', name: 'Infer Training Data Membership' },
             { id: 'AML.T0024.001', name: 'Invert AI Model' },
             { id: 'AML.T0024.002', name: 'Extract AI Model' },
           ]},
           { id: 'AML.T0025', name: 'Exfiltration via Cyber Means' },
           { id: 'AML.T0056', name: 'Extract LLM System Prompt' },
           { id: 'AML.T0057', name: 'LLM Data Leakage' },
           { id: 'AML.T0077', name: 'LLM Response Rendering' },
           { id: 'AML.T0086', name: 'Exfiltration via AI Agent Tool Invocation' },
         ]
       },
    ];
  }
}
