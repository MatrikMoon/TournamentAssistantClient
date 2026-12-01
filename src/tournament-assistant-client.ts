import { Client } from "./client.js";
import { CustomEventEmitter } from "./custom-event-emitter.js";
import { v4 as uuidv4 } from "uuid";
import {
  User,
  Match,
  CoreServer,
  GameplayParameters,
  Map,
  QualifierEvent_EventSettings,
  QualifierEvent_LeaderboardSort,
  Tournament_TournamentSettings_Team,
  Tournament_TournamentSettings_Pool,
  RealtimeScore,
  Role,
  GlobalConfiguration,
  ReplayRetention,
} from "./models/models.js";
import { Packet } from "./models/packets.js";
import { StateManager } from "./state-manager.js";
import { Response, Response_Connect, Response_ResponseType } from "./models/responses.js";
import { Request, Request_LoadSong, Request_ShowPrompt_PromptOption } from "./models/requests.js";
import { Command, Command_ModifyGameplay_Modifier } from "./models/commands.js";
import { masterAddress, masterApiPort, versionCode } from "./constants.js";
import { Channel, Push_QualifierScoreSubmitted, Push_ReplaySubmitted, Push_SongFinished } from "./models/index.js";
import WebSocket from "ws";
import { Timestamp } from "./models/google/protobuf/timestamp.js";

// Created by Moon on 6/12/2022

export * from "./scraper.js";
export * from "./models/models.js";

export type ResponseFromUser = { userId: string; response: Response };
export enum LogLevel {
  Quiet = 0,
  Debug = 1,
  Info = 2,
}

type TAClientEvents = {
  connectedToServer: Response_Connect;
  connectingToServer: {};
  failedToConnectToServer: {};
  disconnectedFromServer: {};

  authorizationRequestedFromServer: string;

  loadSongRequested: [string, string, Request_LoadSong];

  songFinished: Push_SongFinished;
  realtimeScore: RealtimeScore;
  qualifierScoreSubmitted: Push_QualifierScoreSubmitted;
  replaySubmitted: Push_ReplaySubmitted;

  responseReceived: ResponseFromUser;

  joinedTournament: {};
  failedToJoinTournament: {};

  createdTournament: {};
  updatedTournament: {};
  deletedTournament: {};
  failedToCreateTournament: {};
  failedToUpdateTournament: {};
  failedToDeleteTournament: {};

  createdMatch: {};
  updatedMatch: {};
  deletedMatch: {};
  failedToCreateMatch: {};
  failedToUpdateMatch: {};
  failedToDeleteMatch: {};

  createdQualifier: {};
  updatedQualifier: {};
  deletedQualifier: {};
  failedToCreateQualifier: {};
  failedToUpdateQualifier: {};
  failedToDeleteQualifier: {};
};

export class TAClient extends CustomEventEmitter<TAClientEvents> {
  private _imageServer = `https://${masterAddress}:${masterApiPort}`;

  public stateManager: StateManager;

  private uiVersion: number | undefined;
  private logLevel: LogLevel;
  private client?: Client;
  private token = "";

  private shouldHeartbeat = false;
  private heartbeatInterval: NodeJS.Timeout | undefined;

  constructor(uiVersion: number | undefined = undefined, logLevel: LogLevel = LogLevel.Quiet) {
    super();
    this.stateManager = new StateManager();
    this.uiVersion = uiVersion;
    this.logLevel = logLevel;
  }

  // --- Logging --- //
  private logInfo(object: unknown) {
    if (this.logLevel >= LogLevel.Info) {
      console.log(object);
    }
  }

  private logError(object: unknown) {
    if (this.logLevel >= LogLevel.Debug) {
      console.error(object);
    }
  }

  // --- State helpers --- //
  public get isConnected() {
    return this.client?.isConnected ?? false;
  }

  public get isConnecting() {
    return this.client?.readyState === WebSocket.CONNECTING;
  }

  // --- Actions --- //
  public async connect(serverAddress: string, port: string) {
    this.shouldHeartbeat = true;

    this.client = new Client(serverAddress, port, this.token);

    this.client.on("packetReceived", this.handlePacket);

    this.client.on("disconnectedFromServer", () => {
      clearInterval(this.heartbeatInterval!);

      this.logInfo("Disconnected from server!");
      this.emit("disconnectedFromServer", {});
    });

    this.client.on("failedToConnectToServer", () => {
      this.logError("Failed to connect to server!");
      this.emit("failedToConnectToServer", {});
    });

    this.emit("connectingToServer", {});

    // Create a promise that resolves when connected to the server
    const connectPromise = new Promise<Response>((resolve, reject) => {
      const onConnectedToServer = async () => {
        const response = await this.sendRequest({
          type: {
            oneofKind: "connect",
            connect: {
              clientVersion: versionCode,
              uiVersion: this.uiVersion ?? 0,
            },
          },
        });

        if (this.shouldHeartbeat) {
          this.heartbeatInterval = setInterval(() => {
            this.client?.send({
              token: this.token,
              from: this.stateManager.getSelfGuid(),
              id: uuidv4(),
              packet: {
                oneofKind: "heartbeat",
                heartbeat: true,
              },
            });
          }, 10000);
        }

        this.client?.removeListener("connectedToServer", onConnectedToServer);

        clearTimeout(timeout);

        if (response.length <= 0) {
          reject("Server timed out");
        } else {
          resolve(response[0].response);
        }
      };

      // Return what we have after 5 seconds
      const createTimeout = (time: number) => {
        return setTimeout(() => {
          this.client?.removeListener("connectedToServer", onConnectedToServer);
          reject("Server timed out");
        }, time);
      };

      const timeout = createTimeout(30000);

      this.client?.on("connectedToServer", onConnectedToServer);
    });

    this.client.connect();

    return connectPromise;
  }

  public disconnect() {
    this.shouldHeartbeat = false;

    this.logInfo(`Disconnecting from server!`);
    this.client?.disconnect();
  }

  public setAuthToken(token: string) {
    this.token = token;
    this.client?.setToken(token);
  }

  private async uploadImage(bytes: Uint8Array): Promise<string> {
    // If the image is one byte, assume we are uploading no image.
    // This is related to the way I am forced to represent empty Uint8Arrays
    if (bytes.length < 3) {
      return "";
    }

    const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
    const file = new File([blob], "dummy.png", {
      type: "image/png",
    });

    const formData = new FormData();
    formData.append("file", file);

    const response = await fetch(`${this._imageServer}/api/file/upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error("Upload failed: " + error);
    }

    return await response.text();
  }

  private sendCommand(command: Command) {
    this.client?.send({
      token: "", // Overridden in this.send()
      from: this.stateManager.getSelfGuid(),
      id: uuidv4(),
      packet: {
        oneofKind: "command",
        command,
      },
    });
  }

  private async sendRequest(request: Request, to?: string[], timeout: number = 30000): Promise<ResponseFromUser[]> {
    const packet: Packet = {
      token: "", // Overridden in this.send()
      from: this.stateManager.getSelfGuid(),
      id: uuidv4(),
      packet: {
        oneofKind: "request",
        request,
      },
    };

    const responseDictionary: ResponseFromUser[] = [];

    // Create a promise that resolves when all responses are received
    const responsesPromise = new Promise<ResponseFromUser[]>((resolve, reject) => {
      const addListeners = () => {
        this.on("responseReceived", onResponseReceived);
        this.on("authorizationRequestedFromServer", onAuthorizationRequested);
      };

      const removeListeners = () => {
        this.removeListener("responseReceived", onResponseReceived);
        this.removeListener("authorizationRequestedFromServer", onAuthorizationRequested);
      };

      const getUnrespondedUsers = () => {
        const responseUsers = responseDictionary.map((x) => x.userId);
        const expectedUsers = to ?? ["00000000-0000-0000-0000-000000000000"]; // If we didn't forward this to any users, we should expect a response from the server

        if (responseUsers.length === expectedUsers.length) {
          return [];
        }

        const sortedArr1 = responseUsers.slice().sort();
        const sortedArr2 = expectedUsers.slice().sort();

        let waitingForUsers = [];

        for (let i = 0; i < sortedArr2.length; i++) {
          if (i > sortedArr1.length || sortedArr2[i] !== sortedArr1[i]) {
            waitingForUsers.push(sortedArr2[i]);
          }
        }

        return waitingForUsers;
      };

      // Add to the dictionary when the response is to this packet, and from an expected user
      const onResponseReceived = (response: ResponseFromUser) => {
        const expectedUsers = to ?? ["00000000-0000-0000-0000-000000000000"]; // If we didn't forward this to any users, we should expect a response from the server

        if (response.response.respondingToPacketId === packet.id && expectedUsers.includes(response.userId)) {
          responseDictionary.push({
            userId: response.userId,
            response: response.response,
          });

          if (getUnrespondedUsers().length === 0) {
            // All responses are received, clean up and resolve
            removeListeners();
            clearTimeout(timeoutTimer);
            resolve(responseDictionary);
          }
        }
      };

      // Return what we have after 30 seconds, inject errors for users that haven't responded yet
      const createTimeout = (time: number) => {
        return setTimeout(() => {
          const unrespondedUsers = getUnrespondedUsers();

          for (let user of unrespondedUsers) {
            responseDictionary.push({
              userId: user,
              response: {
                type: Response_ResponseType.Fail,
                respondingToPacketId: packet.id,
                details: {
                  oneofKind: undefined,
                },
              },
            });
          }

          removeListeners();
          resolve(responseDictionary);
        }, time);
      };

      const timeoutTimer = createTimeout(timeout);

      // If authorization is requested, we're assuming an external application failed
      // to provide a valid token, so we will combust
      const onAuthorizationRequested = () => {
        clearTimeout(timeoutTimer);
        reject("Authorization token invalid or not provided");
      };

      addListeners();
    });

    this.client?.send(packet);

    return responsesPromise;
  }

  public async sendResponse(response: Response) {
    const packet: Packet = {
      token: this.token,
      from: this.stateManager.getSelfGuid(),
      id: uuidv4(),
      packet: {
        oneofKind: "response",
        response,
      },
    };

    this.client?.send(packet);
  }

  // --- Commands --- //
  // countdownMs of 0 starts the song normally, anything else shows a countdown on the player's screen before starting
  public playSong = (tournamentId: string, gameplayParameters: GameplayParameters, userIds: string[], countdownMs: number = 0) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "playSong",
        playSong: {
          gameplayParameters,
          countdownMs,
        },
      },
    });
  };

  public returnToMenu = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "returnToMenu",
        returnToMenu: true,
      },
    });
  };

  public flipColors = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "modifyGameplay",
        modifyGameplay: {
          modifier: Command_ModifyGameplay_Modifier.InvertColors,
        },
      },
    });
  };

  public flipHands = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "modifyGameplay",
        modifyGameplay: {
          modifier: Command_ModifyGameplay_Modifier.InvertHandedness,
        },
      },
    });
  };

  public disableBlueNotes = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "modifyGameplay",
        modifyGameplay: {
          modifier: Command_ModifyGameplay_Modifier.DisableBlueNotes,
        },
      },
    });
  };

  public disableRedNotes = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "modifyGameplay",
        modifyGameplay: {
          modifier: Command_ModifyGameplay_Modifier.DisableRedNotes,
        },
      },
    });
  };

  public showLoadedImage = (tournamentId: string, userIds: string[], show = true) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "streamSyncShowImage",
        streamSyncShowImage: show,
      },
    });
  };

  public showColor = (tournamentId: string, color: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "showColorForStreamSync",
        showColorForStreamSync: {
          color,
        },
      },
    });
  };

  public delayTestFinished = (tournamentId: string, userIds: string[]) => {
    this.sendCommand({
      tournamentId,
      forwardTo: userIds,
      type: {
        oneofKind: "delayTestFinish",
        delayTestFinish: true,
      },
    });
  };

  // --- Requests --- //
  public joinTournament = async (tournamentId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "join",
        join: {
          tournamentId,
          password: "",
          modList: [],
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public leaveTournament = async (tournamentId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "leaveTournament",
        leaveTournament: { tournamentId },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public getLeaderboard = async (tournamentId: string, qualifierId: string, mapId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "qualifierScores",
        qualifierScores: {
          tournamentId: tournamentId,
          eventId: qualifierId,
          mapId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public loadSong = async (tournamentId: string, levelId: string, userIds: string[], timeout?: number) => {
    const response = await this.sendRequest(
      {
        type: {
          oneofKind: "loadSong",
          loadSong: {
            tournamentId,
            forwardTo: userIds,
            levelId,
            customHostUrl: "",
          },
        },
      },
      userIds,
      timeout
    );

    if (response.length <= 0) {
      throw new Error("Server timed out, or no users responded");
    }

    return response;
  };

  public loadImage = async (tournamentId: string, bitmap: Uint8Array, userIds: string[]) => {
    const response = await this.sendRequest(
      {
        type: {
          oneofKind: "preloadImageForStreamSync",
          preloadImageForStreamSync: {
            tournamentId,
            forwardTo: userIds,
            fileId: uuidv4(),
            data: bitmap,
            compressed: false,
          },
        },
      },
      userIds
    );

    if (response.length <= 0) {
      throw new Error("Server timed out, or no users responded");
    }

    return response;
  };

  public showPrompt = async (
    tournamentId: string,
    userIds: string[],
    titleText: string,
    bodyText: string,
    canClose: boolean,
    options: Request_ShowPrompt_PromptOption[],
    timer?: number
  ) => {
    const response = await this.sendRequest(
      {
        type: {
          oneofKind: "showPrompt",
          showPrompt: {
            tournamentId,
            forwardTo: userIds,
            promptId: uuidv4(),
            messageTitle: titleText,
            messageText: bodyText,
            showTimer: !!timer,
            timeout: timer ?? 0,
            canClose: canClose,
            options,
          },
        },
      },
      userIds,
      timer ? timer * 1000 : timer
    );

    if (response.length <= 0) {
      throw new Error("Server timed out, or no users responded");
    }

    return response;
  };

  public refundAttempts = async (
    tournamentId: string,
    qualifierId: string,
    mapId: string,
    platformId: string,
    count: number
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "refundAttempts",
        refundAttempts: {
          tournamentId,
          eventId: qualifierId,
          mapId,
          platformId,
          count,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out, or no users responded");
    }

    return response;
  };

  // --- Packet Handler --- //
  private handlePacket = (packet: Packet) => {
    this.stateManager.handlePacket(packet);

    // if (packet.packet.oneofKind !== "acknowledgement") {
    //   const send: Packet = {
    //     token: this.token,
    //     from: this.stateManager.getSelfGuid(),
    //     id: uuidv4(),
    //     packet: {
    //       oneofKind: "acknowledgement",
    //       acknowledgement: {
    //         packetId: packet.id,
    //         type: Acknowledgement_AcknowledgementType.MessageReceived,
    //       },
    //     },
    //   };

    //   this.client?.send(send);
    // }

    if (packet.packet.oneofKind === "command") {
      const command = packet.packet.command;

      if (command.type.oneofKind === "discordAuthorize") {
        this.emit("authorizationRequestedFromServer", command.type.discordAuthorize);
      }
    } else if (packet.packet.oneofKind === "request") {
      const request = packet.packet.request;

      if (request.type.oneofKind === "loadSong") {
        this.emit("loadSongRequested", [packet.id, packet.from, request.type.loadSong]);
      }
    } else if (packet.packet.oneofKind === "response") {
      const response = packet.packet.response;

      this.emit("responseReceived", {
        userId: packet.from,
        response: response,
      });

      if (response.details.oneofKind === "connect") {
        const connect = response.details.connect;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully connected to server!`);
          this.emit("connectedToServer", connect);
        } else {
          this.logError(`Failed to connect to server. Message: ${connect.message}`);
          this.emit("failedToConnectToServer", {});
        }
      } else if (response.details.oneofKind === "join") {
        const join = response.details.join;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully joined tournament!`);
          this.emit("joinedTournament", {});
        } else {
          this.logError(`Failed to join server. Message: ${join.message}`);
          this.emit("failedToJoinTournament", {});
        }
      } else if (response.details.oneofKind === "createTournament") {
        const createTournament = response.details.createTournament;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully created tournament!`);
          this.emit("createdTournament", {});
        } else {
          this.logError(`Failed to create tournament. Message: ${createTournament.message}`);
          this.emit("failedToCreateTournament", {});
        }
      } else if (response.details.oneofKind === "updateTournament") {
        const updateTournament = response.details.updateTournament;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully modified tournament!`);
          this.emit("updatedTournament", {});
        } else {
          this.logError(`Failed update tournament. Message: ${updateTournament.message}`);
          this.emit("failedToUpdateTournament", {});
        }
      } else if (response.details.oneofKind === "deleteTournament") {
        const deleteTournament = response.details.deleteTournament;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully deleted tournament!`);
          this.emit("deletedTournament", {});
        } else {
          this.logError(`Failed to delete tournament. Message: ${deleteTournament.message}`);
          this.emit("failedToDeleteTournament", {});
        }
      } else if (response.details.oneofKind === "createMatch") {
        const createMatch = response.details.createMatch;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully created match!`);
          this.emit("createdMatch", {});
        } else {
          this.logError(`Failed to create Match. Message: ${createMatch.message}`);
          this.emit("failedToCreateMatch", {});
        }
      } else if (response.details.oneofKind === "updateMatch") {
        const updateMatch = response.details.updateMatch;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully modified match!`);
          this.emit("updatedMatch", {});
        } else {
          this.logError(`Failed update Match. Message: ${updateMatch.message}`);
          this.emit("failedToUpdateMatch", {});
        }
      } else if (response.details.oneofKind === "deleteMatch") {
        const deleteMatch = response.details.deleteMatch;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully deleted match!`);
          this.emit("deletedMatch", {});
        } else {
          this.logError(`Failed to delete Match. Message: ${deleteMatch.message}`);
          this.emit("failedToDeleteMatch", {});
        }
      } else if (response.details.oneofKind === "createQualifierEvent") {
        const createQualifierEvent = response.details.createQualifierEvent;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully created qualifier!`);
          this.emit("createdQualifier", {});
        } else {
          this.logError(`Failed to create qualifier. Message: ${createQualifierEvent.message}`);
          this.emit("failedToCreateQualifier", {});
        }
      } else if (response.details.oneofKind === "updateQualifierEvent") {
        const modifyQualifier = response.details.updateQualifierEvent;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully modified qualifier!`);
          this.emit("updatedQualifier", {});
        } else {
          this.logError(`Failed to update qualifier. Message: ${modifyQualifier.message}`);
          this.emit("failedToUpdateQualifier", {});
        }
      } else if (response.details.oneofKind === "deleteQualifierEvent") {
        const deleteQualifierEvent = response.details.deleteQualifierEvent;

        if (response.type === Response_ResponseType.Success) {
          this.logInfo(`Successfully deleted qualifier!`);
          this.emit("deletedQualifier", {});
        } else {
          this.logError(`Failed to delete qualifier. Message: ${deleteQualifierEvent.message}`);
          this.emit("failedToDeleteQualifier", {});
        }
      }
    } else if (packet.packet.oneofKind === "push") {
      const push = packet.packet.push;

      if (push.data.oneofKind === "songFinished") {
        this.emit("songFinished", push.data.songFinished);
      } else if (push.data.oneofKind === "realtimeScore") {
        this.emit("realtimeScore", push.data.realtimeScore);
      } else if (push.data.oneofKind === "qualifierScoreSubmtited") {
        this.emit("qualifierScoreSubmitted", push.data.qualifierScoreSubmtited);
      } else if (push.data.oneofKind === "replaySubmitted") {
        this.emit("replaySubmitted", push.data.replaySubmitted);
      }
    }
  };

  // --- State Actions --- //
  public updateUser = async (tournamentId: string, user: User) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "updateUser",
        updateUser: {
          tournamentId,
          user,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public createMatch = async (tournamentId: string, match: Match) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "createMatch",
        createMatch: {
          tournamentId,
          match,
        },
      },
    });

    // Checking oneOfKind here helps typescript identify what type of response it is
    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addUserToMatch = async (tournamentId: string, matchId: string, userId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addUserToMatch",
        addUserToMatch: {
          tournamentId,
          matchId,
          userId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeUserFromMatch = async (tournamentId: string, matchId: string, userId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeUserFromMatch",
        removeUserFromMatch: {
          tournamentId,
          matchId,
          userId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setMatchLeader = async (tournamentId: string, matchId: string, userId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setMatchLeader",
        setMatchLeader: {
          tournamentId,
          matchId,
          userId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setMatchMap = async (tournamentId: string, matchId: string, map: Map) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setMatchMap",
        setMatchMap: {
          tournamentId,
          matchId,
          map,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public deleteMatch = async (tournamentId: string, matchId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "deleteMatch",
        deleteMatch: {
          tournamentId,
          matchId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public createQualifierEvent = async (
    tournamentId: string,
    name: string,
    infoChannelId: string,
    maps: Map[],
    flags: QualifierEvent_EventSettings,
    sort: QualifierEvent_LeaderboardSort,
    qualifierImage: Uint8Array,
    startTime?: Date,
    endTime?: Date
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "createQualifierEvent",
        createQualifierEvent: {
          tournamentId,
          event: {
            guid: "",
            name,
            infoChannel: {
              id: infoChannelId,
              name: "dummy",
            },
            qualifierMaps: maps,
            flags,
            sort,
            image: await this.uploadImage(qualifierImage),
            startTime: startTime ? Timestamp.fromDate(startTime) : undefined,
            endTime: endTime ? Timestamp.fromDate(endTime) : undefined,
          },
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierName = async (tournamentId: string, qualifierId: string, qualifierName: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierName",
        setQualifierName: {
          tournamentId,
          qualifierId,
          qualifierName,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierImage = async (tournamentId: string, qualifierId: string, qualifierImage: Uint8Array) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierImage",
        setQualifierImage: {
          tournamentId,
          qualifierId,
          qualifierImage: await this.uploadImage(qualifierImage),
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierInfoChannel = async (tournamentId: string, qualifierId: string, infoChannel: Channel) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierInfoChannel",
        setQualifierInfoChannel: {
          tournamentId,
          qualifierId,
          infoChannel,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierFlags = async (
    tournamentId: string,
    qualifierId: string,
    qualifierFlags: QualifierEvent_EventSettings
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierFlags",
        setQualifierFlags: {
          tournamentId,
          qualifierId,
          qualifierFlags,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierLeaderboardSort = async (
    tournamentId: string,
    qualifierId: string,
    qualifierLeaderboardSort: QualifierEvent_LeaderboardSort
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierLeaderboardSort",
        setQualifierLeaderboardSort: {
          tournamentId,
          qualifierId,
          qualifierLeaderboardSort,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setQualifierStartTime = async (tournamentId: string, qualifierId: string, startTime?: Date) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierStartTime",
        setQualifierStartTime: {
          tournamentId,
          qualifierId,
          startTime: startTime ? Timestamp.fromDate(startTime) : undefined,
        },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public setQualifierEndTime = async (tournamentId: string, qualifierId: string, endTime?: Date) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setQualifierEndTime",
        setQualifierEndTime: {
          tournamentId,
          qualifierId,
          endTime: endTime ? Timestamp.fromDate(endTime) : undefined,
        },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public addQualifierMaps = async (tournamentId: string, qualifierId: string, maps: Map[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addQualifierMaps",
        addQualifierMaps: {
          tournamentId,
          qualifierId,
          maps,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public updateQualifierMap = async (tournamentId: string, qualifierId: string, map: Map) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "updateQualifierMap",
        updateQualifierMap: {
          tournamentId,
          qualifierId,
          map,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeQualifierMap = async (tournamentId: string, qualifierId: string, mapId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeQualifierMap",
        removeQualifierMap: {
          tournamentId,
          qualifierId,
          mapId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public deleteQualifierEvent = async (tournamentId: string, qualifierId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "deleteQualifierEvent",
        deleteQualifierEvent: {
          tournamentId,
          qualifierId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addAuthorizedUser = async (tournamentId: string, discordId: string, roleIds: string[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addAuthorizedUser",
        addAuthorizedUser: {
          tournamentId,
          discordId,
          roleIds,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeAuthorizedUser = async (tournamentId: string, discordId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeAuthorizedUser",
        removeAuthorizedUser: {
          tournamentId,
          discordId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public getAuthorizedUsers = async (tournamentId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "getAuthorizedUsers",
        getAuthorizedUsers: {
          tournamentId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public getDiscordInfo = async (tournamentId: string, discordId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "getDiscordInfo",
        getDiscordInfo: {
          tournamentId,
          discordId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public getBotTokensForUser = async (ownerDiscordId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "getBotTokensForUser",
        getBotTokensForUser: {
          ownerDiscordId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public generateBotToken = async (username: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "generateBotToken",
        generateBotToken: {
          username,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public revokeBotToken = async (botTokenGuid: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "revokeBotToken",
        revokeBotToken: {
          botTokenGuid,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public getWebhooks = async (tournamentId: string) => {
    const response = await this.sendRequest({
      type: { oneofKind: "getWebhooks", getWebhooks: { tournamentId } },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public createWebhook = async (
    tournamentId: string,
    url: string,
    triggers: bigint,
    signingSecret: string = ""
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "createWebhook",
        createWebhook: { tournamentId, url, triggers, signingSecret },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public updateWebhook = async (
    tournamentId: string,
    webhookGuid: string,
    url: string,
    triggers: bigint,
    replaceSigningSecret: boolean = false,
    signingSecret: string = ""
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "updateWebhook",
        updateWebhook: {
          tournamentId,
          webhookGuid,
          url,
          triggers,
          replaceSigningSecret,
          signingSecret,
        },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public deleteWebhook = async (tournamentId: string, webhookGuid: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "deleteWebhook",
        deleteWebhook: { tournamentId, webhookGuid },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public createTournament = async (
    serverAddress: string,
    serverName: string,
    serverPort: string,
    serverWebsocketPort: string,
    name: string,
    tournamentImage: Uint8Array = new Uint8Array([1]),
    enableTeams: boolean = false,
    enablePools: boolean = false,
    showTournamentButton: boolean = true,
    showQualifierButton: boolean = true,
    roles: Role[] = [],
    teams: Tournament_TournamentSettings_Team[] = [],
    scoreUpdateFrequency: number = 30,
    bannedMods: string[] = [],
    pools: Tournament_TournamentSettings_Pool[] = [],
    allowUnauthorizedView: boolean = false,
    enableReplayStreaming: boolean = false,
    allowMockClients: boolean = false
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "createTournament",
        createTournament: {
          tournament: {
            guid: uuidv4(), // will be overridden on server side
            users: [],
            matches: [],
            qualifiers: [],
            settings: {
              tournamentName: name,
              tournamentImage: await this.uploadImage(tournamentImage),
              enableTeams,
              enablePools,
              enableReplayStreaming,
              enableReplayRecording: false,
              replayRetention: ReplayRetention.ThirtyDays,
              updatedAt: 0n, // set by the server
              autoHideAt: 0n, // set by the server
              allowMockClients,
              isBkTournament: false,
              beatKhanaTournamentGuid: "",
              showTournamentButton,
              showQualifierButton,
              roles,
              teams,
              scoreUpdateFrequency,
              bannedMods,
              pools,
              allowUnauthorizedView,
              myPermissions: [],
            },
            server: {
              address: serverAddress,
              name: serverName,
              port: +serverPort,
              websocketPort: +serverWebsocketPort,
            },
          },
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentName = async (tournamentId: string, tournamentName: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentName",
        setTournamentName: {
          tournamentId,
          tournamentName,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentImage = async (tournamentId: string, tournamentImage: Uint8Array) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentImage",
        setTournamentImage: {
          tournamentId,
          tournamentImage: await this.uploadImage(tournamentImage),
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentEnableTeams = async (tournamentId: string, enableTeams: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentEnableTeams",
        setTournamentEnableTeams: {
          tournamentId,
          enableTeams,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentEnablePools = async (tournamentId: string, enablePools: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentEnablePools",
        setTournamentEnablePools: {
          tournamentId,
          enablePools,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentEnableReplayStreaming = async (tournamentId: string, enableReplayStreaming: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentEnableReplayStreaming",
        setTournamentEnableReplayStreaming: {
          tournamentId,
          enableReplayStreaming,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentEnableReplayRecording = async (tournamentId: string, enableReplayRecording: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentEnableReplayRecording",
        setTournamentEnableReplayRecording: {
          tournamentId,
          enableReplayRecording,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentReplayRetention = async (tournamentId: string, replayRetention: ReplayRetention) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentReplayRetention",
        setTournamentReplayRetention: {
          tournamentId,
          replayRetention,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  // Pages start at 0, the newest replays come first
  public getReplays = async (tournamentId: string, page: number, pageSize: number) => {
    const response = await this.sendRequest({
      type: { oneofKind: "getReplays", getReplays: { tournamentId, page, pageSize } },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public deleteReplay = async (tournamentId: string, replayGuid: string) => {
    const response = await this.sendRequest({
      type: { oneofKind: "deleteReplay", deleteReplay: { tournamentId, replayGuid } },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  // Replays can be larger than a packet, so they are downloaded over the REST API with the same token
  public downloadReplay = async (downloadUrl: string): Promise<Uint8Array> => {
    const response = await fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });

    if (!response.ok) {
      throw new Error("Download failed: " + (await response.text()));
    }

    return new Uint8Array(await response.arrayBuffer());
  };

  public setTournamentAllowMockClients = async (tournamentId: string, allowMockClients: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentAllowMockClients",
        setTournamentAllowMockClients: {
          tournamentId,
          allowMockClients,
        },
      },
    });

    if (response.length <= 0) throw new Error("Server timed out");
    return response[0].response;
  };

  public setTournamentShowTournamentButton = async (tournamentId: string, showTournamentButton: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentShowTournamentButton",
        setTournamentShowTournamentButton: {
          tournamentId,
          showTournamentButton,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentShowQualifierButton = async (tournamentId: string, showQualifierButton: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentShowQualifierButton",
        setTournamentShowQualifierButton: {
          tournamentId,
          showQualifierButton,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentAllowUnauthorizedView = async (tournamentId: string, allowUnauthorizedView: boolean) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentAllowUnauthorizedView",
        setTournamentAllowUnauthorizedView: {
          tournamentId,
          allowUnauthorizedView,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentScoreUpdateFrequency = async (tournamentId: string, scoreUpdateFrequency: number) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentScoreUpdateFrequency",
        setTournamentScoreUpdateFrequency: {
          tournamentId,
          scoreUpdateFrequency,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentBannedMods = async (tournamentId: string, bannedMods: string[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentBannedMods",
        setTournamentBannedMods: {
          tournamentId,
          bannedMods,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addTournamentRole = async (tournamentId: string, role: Role) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addTournamentRole",
        addTournamentRole: {
          tournamentId,
          role,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentRoleName = async (tournamentId: string, roleId: string, roleName: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentRoleName",
        setTournamentRoleName: {
          tournamentId,
          roleId,
          roleName,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentRolePermissions = async (tournamentId: string, roleId: string, permissions: string[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentRolePermissions",
        setTournamentRolePermissions: {
          tournamentId,
          roleId,
          permissions,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeTournamentRole = async (tournamentId: string, roleId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeTournamentRole",
        removeTournamentRole: {
          tournamentId,
          roleId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addTournamentTeam = async (tournamentId: string, name: string, image: Uint8Array) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addTournamentTeam",
        addTournamentTeam: {
          tournamentId,
          team: {
            guid: uuidv4(), // will be overridden on server side
            name,
            image: await this.uploadImage(image),
          },
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentTeamName = async (tournamentId: string, teamId: string, teamName: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentTeamName",
        setTournamentTeamName: {
          tournamentId,
          teamId,
          teamName,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentTeamImage = async (tournamentId: string, teamId: string, teamImage: Uint8Array) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentTeamImage",
        setTournamentTeamImage: {
          tournamentId,
          teamId,
          teamImage: await this.uploadImage(teamImage),
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeTournamentTeam = async (tournamentId: string, teamId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeTournamentTeam",
        removeTournamentTeam: {
          tournamentId,
          teamId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addTournamentPool = async (tournamentId: string, name: string, image: Uint8Array, maps: Map[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addTournamentPool",
        addTournamentPool: {
          tournamentId,
          pool: {
            guid: uuidv4(), // Will be overridden on server side
            name,
            image: await this.uploadImage(image),
            maps,
          },
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentPoolName = async (tournamentId: string, poolId: string, poolName: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentPoolName",
        setTournamentPoolName: {
          tournamentId,
          poolId,
          poolName,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public setTournamentPoolImage = async (tournamentId: string, poolId: string, image: Uint8Array) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setTournamentPoolImage",
        setTournamentPoolImage: {
          tournamentId,
          poolId,
          poolImage: await this.uploadImage(image),
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addTournamentPoolMaps = async (tournamentId: string, poolId: string, maps: Map[]) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addTournamentPoolMaps",
        addTournamentPoolMaps: {
          tournamentId,
          poolId,
          maps,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public updateTournamentPoolMap = async (tournamentId: string, poolId: string, map: Map) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "updateTournamentPoolMap",
        updateTournamentPoolMap: {
          tournamentId,
          poolId,
          map,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeTournamentPoolMap = async (tournamentId: string, poolId: string, mapId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeTournamentPoolMap",
        removeTournamentPoolMap: {
          tournamentId,
          poolId,
          mapId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public removeTournamentPool = async (tournamentId: string, poolId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "removeTournamentPool",
        removeTournamentPool: {
          tournamentId,
          poolId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public deleteTournament = async (tournamentId: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "deleteTournament",
        deleteTournament: {
          tournamentId,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public addServer = async (server: CoreServer, authToken?: string) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "addServer",
        addServer: {
          server,
          authToken: authToken ?? "",
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }

    return response[0].response;
  };

  public getGlobalConfiguration = async () => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "getGlobalConfiguration",
        getGlobalConfiguration: {},
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }
    return response[0].response;
  };

  public updateGlobalConfiguration = async (configuration: GlobalConfiguration) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "updateGlobalConfiguration",
        updateGlobalConfiguration: { configuration },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }
    return response[0].response;
  };

  public setBKTournamentLink = async (
    tournamentId: string,
    isBKTournament: boolean,
    beatKhanaTournamentGuid: string
  ) => {
    const response = await this.sendRequest({
      type: {
        oneofKind: "setBkTournamentLink",
        setBkTournamentLink: {
          tournamentId,
          isBkTournament: isBKTournament,
          beatKhanaTournamentGuid,
        },
      },
    });

    if (response.length <= 0) {
      throw new Error("Server timed out");
    }
    return response[0].response;
  };
}
