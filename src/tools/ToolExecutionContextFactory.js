import { getRequiredCharacterId } from "../character/config.js";
import { executeImageGenerationTool } from "./ImageGenerationToolRunner.js";

/** Keep request-wide services private. Each definition receives only its own operation. */
export class ToolExecutionContextFactory {
  constructor({
    configManager,
    imageGenerator,
    generationRepository,
    messageActionService,
    participantService,
    connections = new Map(),
  }) {
    Object.assign(this, {
      configManager,
      imageGenerator,
      generationRepository,
      messageActionService,
      participantService,
      connections,
    });
    this.characterId = getRequiredCharacterId(configManager);
  }

  create(request) {
    const { channel, channelPort, generationId, delivery, abortSignal } =
      request;
    return {
      channel,
      channelPort,
      generationId,
      delivery,
      abortSignal,
      canUseTool: (tool) =>
        this.connections.get(tool.targetPlatform)?.canUseTool(tool, request) ??
        false,
      forTool: (tool, signal) =>
        this.#bind(tool, {
          ...request,
          characterId: this.characterId,
          abortSignal: signal,
        }),
    };
  }

  #bind(tool, request) {
    switch (tool.name) {
      case "reply":
      case "react": {
        const action = tool.name;
        return {
          [action]: (input) =>
            this.messageActionService[action](input, request),
        };
      }
      case "list_members":
        return {
          listMembers: (input) =>
            this.participantService.listMembers(input, request),
        };
      case "get_member_status":
        return {
          getStatus: (input) =>
            this.participantService.getStatus(input, request),
        };
      case "set_discord_status":
      case "set_discord_activity": {
        const user = this.connections.get(tool.targetPlatform)?.client?.user;
        if (!user) return {};
        return tool.name === "set_discord_status"
          ? { setStatus: (status) => user.setStatus(status) }
          : { setActivities: (activities) => user.setPresence({ activities }) };
      }
      case "generate_photo":
      case "generate_selfie":
      case "generate_screenshot":
        return {
          characterId: this.characterId,
          generateImage: (args, spec) =>
            executeImageGenerationTool(
              args,
              {
                ...request,
                imageGenerator: this.imageGenerator,
                generationRepository: this.generationRepository,
                configManager: this.configManager,
              },
              spec,
            ),
        };
      default:
        return {};
    }
  }
}
