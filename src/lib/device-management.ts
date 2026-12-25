import { setTimeout as delay } from 'node:timers/promises';
import { ACTIONS, DeviceManagement } from '@iobroker/dm-utils';
import type {
    ActionContext,
    ConfigItemAny,
    DeviceLoadContext,
    DeviceRefresh,
    InstanceDetails,
} from '@iobroker/dm-utils';
import type { Tasker } from './adapter';
import { directReleaseIndex } from './app-updates';
import { formatEventDefinitions } from './phone-events';
import { TaskerProjectImportRequiredError, taskerProjectDownloadUrl, taskerProjectVersion } from './project';
import { deviceUrl, taskId, tokenPattern } from './protocol';
import type { Endpoint } from './protocol';

const tr = (en: string, de: string): { en: string; de: string } => ({ en, de });

const downloadLink = (href: string, label: ioBroker.StringOrTranslated): ConfigItemAny =>
    ({ type: 'staticLink', href, label, target: '_blank', newLine: true }) as unknown as ConfigItemAny;
const sendProjectLabel = tr('Send to phone', 'Ans Handy senden');
// Admin allows five seconds for each device action response, including progress updates.
const progressIntervalMs = 2_000;

const projectReasons = {
    update: tr('Import the new project XML in Tasker.', 'Die neue Projekt-XML in Tasker importieren.'),
    appUpdates: tr(
        'Reimport to enable app version reporting and update checks. Existing task controls continue to work.',
        'Für App-Version und Update-Check neu importieren. Die bestehende Task-Steuerung funktioniert weiterhin.',
    ),
    handler: tr(
        'Import a newer project to use the task controls.',
        'Für die Task-Steuerung ein neueres Projekt importieren.',
    ),
    protocol: tr(
        'The installed project uses an older protocol.',
        'Das installierte Projekt verwendet ein älteres Protokoll.',
    ),
    adapter: tr('Update the ioBroker.tasker adapter first.', 'Zuerst den Adapter ioBroker.tasker aktualisieren.'),
};

export class TaskerDeviceManagement extends DeviceManagement<Tasker> {
    protected get log(): ioBroker.Logger {
        const log = super.log;
        return {
            ...log,
            // Form submissions can contain the device token.
            debug: message => {
                if (!message.startsWith('DeviceManagement received:')) {
                    log.debug(message);
                }
            },
        };
    }

    protected getInstanceInfo(): InstanceDetails {
        return {
            apiVersion: 'v3',
            actions: [
                {
                    id: 'newDevice',
                    title: '',
                    description: tr('Add Tasker device', 'Tasker-Gerät hinzufügen'),
                    handler: async ctx => ({
                        refresh: await this.perform(ctx, async () => {
                            const result = await this.connectionForm(ctx);
                            if (result) {
                                await this.adapter.addDevice(result.endpoint, result.name);
                            }
                        }),
                    }),
                },
                {
                    id: 'checkTaskerAppUpdates',
                    icon: 'update',
                    description: tr('Check for Tasker app updates', 'Tasker-App auf Updates prüfen'),
                    handler: async ctx => ({
                        refresh: await this.perform(ctx, async () => {
                            const { version } = await this.adapter.checkTaskerAppUpdates();
                            await ctx.showMessage(
                                tr(
                                    `Latest stable Tasker direct version: ${version}`,
                                    `Aktuelle stabile Tasker-Direktversion: ${version}`,
                                ),
                            );
                        }),
                    }),
                },
            ],
        };
    }

    protected loadDevices(context: DeviceLoadContext<string>): void {
        const devices = this.adapter.managedDevices;
        context.setTotalDevices(devices.length);
        for (const { id, settings, app, address } of devices) {
            const path = `${this.adapter.namespace}.devices.${id}`;
            const handlerTarget = this.adapter.availableHandlerVersion(id);
            const info = (state: string, label: ioBroker.StringOrTranslated): ConfigItemAny => ({
                type: 'state',
                foreign: true,
                oid: `${path}.info.${state}`,
                label,
            });
            const items: Record<string, ConfigItemAny> = {
                taskerVersion: info('taskerVersion', tr('Installed Tasker app', 'Installierte Tasker-App')),
                handlerVersion: info(
                    'handlerVersion',
                    tr('Installed ioBroker handler', 'Installierter ioBroker-Handler'),
                ),
                projectVersion: info('projectVersion', tr('Installed Tasker project', 'Installiertes Tasker-Projekt')),
                projectLatestVersion: info(
                    'projectLatestVersion',
                    tr('Bundled Tasker project', 'Mitgeliefertes Tasker-Projekt'),
                ),
                lastError: info('lastError', tr('Device or update error', 'Geräte- oder Updatefehler')),
                lastCommandError: info(
                    'lastCommandError',
                    tr('Last failed command', 'Letzter fehlgeschlagener Befehl'),
                ),
            };
            if (app?.edition === 'direct') {
                items.taskerLatestVersion = info(
                    'taskerLatestVersion',
                    tr('Latest stable direct version', 'Aktuelle stabile Direktversion'),
                );
            }
            const controls: NonNullable<Parameters<typeof context.addDevice>[0]['controls']> = [];
            if (settings.enabled) {
                for (const task of settings.tasks) {
                    const key = taskId(task);
                    const state = `${path}.tasks.${key}`;
                    controls.push({
                        id: key,
                        type: 'button',
                        label: task,
                        getStateHandler: () => this.controlState(state),
                        handler: async () => {
                            await this.adapter.setForeignStateAsync(state, true, false);
                            return this.controlState(state);
                        },
                    });
                }
            }
            context.addDevice({
                id,
                name: settings.name,
                identifier: address,
                enabled: settings.enabled,
                status: {
                    connection: {
                        stateId: `${path}.info.online`,
                        mapping: { true: 'connected', false: 'disconnected' },
                    },
                },
                customInfo: { id, schema: { type: 'panel', items } },
                indicators: [
                    {
                        id: 'taskerHandlerUpdateAvailable',
                        value: { stateId: `${path}.info.updateAvailable` },
                        color: 'info',
                        icon: 'update',
                        text: tr('Handler update', 'Handler-Update'),
                        tooltip: handlerTarget
                            ? tr(
                                  `Install ioBroker handler revision ${handlerTarget} on the phone.`,
                                  `ioBroker-Handler-Revision ${handlerTarget} auf dem Handy installieren.`,
                              )
                            : tr(
                                  'Update the ioBroker handler on the phone.',
                                  'ioBroker-Handler auf dem Handy aktualisieren.',
                              ),
                        actionId: ACTIONS.UPDATE,
                    },
                    {
                        id: 'taskerProjectNotice',
                        value: { stateId: `${path}.info.projectNotice` },
                        color: 'warning',
                        icon: 'update',
                        text: tr('Tasker project', 'Tasker-Projekt'),
                        tooltip: tr('Tasker project update information', 'Update-Hinweis zum Tasker-Projekt'),
                        actionId: 'showTaskerProject',
                        levels: Object.entries(projectReasons).map(([value, tooltip]) => ({ value, tooltip })),
                    },
                    {
                        id: 'taskerAppUpdateAvailable',
                        value: { stateId: `${path}.info.taskerUpdateAvailable` },
                        color: 'warning',
                        icon: 'update',
                        text: tr('Tasker app', 'Tasker-App'),
                        tooltip: tr('Tasker app update available', 'Update für die Tasker-App verfügbar'),
                        ...(app?.edition === 'direct' && { actionId: 'downloadTaskerApp' }),
                    },
                ],
                controls,
                actions: [
                    {
                        id: 'showTaskerProject',
                        description: tr('Tasker project update', 'Tasker-Projekt aktualisieren'),
                        handler: (_device, ctx) => this.refresh(ctx, () => this.showProject(ctx, id), 'none'),
                    },
                    ...(app?.edition === 'direct'
                        ? [
                              {
                                  id: 'downloadTaskerApp',
                                  description: tr(
                                      'Open official Tasker APK download',
                                      'Offiziellen Tasker-APK-Download öffnen',
                                  ),
                                  handler: async (_device: string, ctx: ActionContext) => {
                                      const release = this.adapter.latestTaskerAppRelease;
                                      await this.showDownload(
                                          ctx,
                                          tr('Tasker direct download', 'Tasker-Direktdownload'),
                                          release?.url ?? directReleaseIndex,
                                          release
                                              ? `Tasker ${release.version} APK`
                                              : tr('Official release archive', 'Offizielles Versionsarchiv'),
                                      );
                                      return { refresh: 'none' as const };
                                  },
                              },
                          ]
                        : []),
                    {
                        id: 'settings',
                        description: tr('Edit connection', 'Verbindung bearbeiten'),
                        handler: (_device, ctx) =>
                            this.refresh(ctx, async () => {
                                const result = await this.connectionForm(ctx, {
                                    name: settings.name,
                                    address,
                                    recoverAddress: settings.recoverAddress,
                                });
                                if (result) {
                                    await this.adapter.editDevice(
                                        id,
                                        result.endpoint,
                                        result.name,
                                        result.recoverAddress,
                                    );
                                }
                            }),
                    },
                    {
                        id: 'testConnection',
                        title: tr('Test connection', 'Verbindung testen'),
                        description: tr('Test connection', 'Verbindung testen'),
                        handler: (_device, ctx) =>
                            this.refresh(ctx, async () => {
                                const version = await this.adapter.testDevice(id);
                                await ctx.showMessage(version ? `Tasker ✓ · Handler ${version}` : 'Tasker ✓');
                            }),
                    },
                    {
                        id: 'tasks',
                        title: tr('Load tasks', 'Tasks laden'),
                        description: tr('Select tasks to show as buttons', 'Tasks für Schaltflächen auswählen'),
                        handler: (_device, ctx) => this.refresh(ctx, () => this.taskForm(ctx, id, settings.tasks)),
                    },
                    {
                        id: 'phoneEvents',
                        title: tr('Phone events', 'Telefonereignisse'),
                        description: tr(
                            'Configure states published by Tasker',
                            'Von Tasker gemeldete Zustände konfigurieren',
                        ),
                        handler: (_device, ctx) =>
                            this.refresh(ctx, async () => {
                                const data = await ctx.showForm(
                                    {
                                        type: 'panel',
                                        items: {
                                            events: {
                                                type: 'text',
                                                minRows: 3,
                                                label: tr(
                                                    'One event per line (name:type)',
                                                    'Ein Ereignis je Zeile (Name:Typ)',
                                                ),
                                                placeholder: 'battery:number\ncar_connected:boolean\nmode:string',
                                            },
                                        },
                                    },
                                    { data: { events: formatEventDefinitions(settings.events) } },
                                );
                                if (data) {
                                    await this.adapter.configurePhoneEvents(id, String(data.events ?? ''));
                                }
                            }),
                    },
                    {
                        id: ACTIONS.ENABLE_DISABLE,
                        description: tr('Enable or disable device', 'Gerät aktivieren oder deaktivieren'),
                        handler: (_device, ctx) => this.refresh(ctx, () => this.adapter.toggleDevice(id)),
                    },
                    {
                        id: ACTIONS.UPDATE,
                        description: tr('Retry handler update', 'Handler-Update erneut versuchen'),
                        confirmation: tr(
                            'Install the ioBroker handler update on the phone?',
                            'Das ioBroker-Handler-Update auf dem Handy installieren?',
                        ),
                        handler: (_device, ctx) =>
                            this.refresh(ctx, () =>
                                this.withProgress(
                                    ctx,
                                    tr('Installing handler update', 'Handler-Update wird installiert'),
                                    () => this.adapter.retryUpdate(id),
                                ),
                            ),
                    },
                    ...(this.adapter.canSendProject(id)
                        ? [
                              {
                                  id: 'sendTaskerProject',
                                  title: sendProjectLabel,
                                  description: tr(
                                      'Save the Tasker project in Downloads',
                                      'Das Tasker-Projekt in Downloads speichern',
                                  ),
                                  handler: (_device: string, ctx: ActionContext) =>
                                      this.refresh(ctx, () => this.sendProject(ctx, id)),
                              },
                          ]
                        : []),
                    {
                        id: 'delete',
                        description: tr('Remove device', 'Gerät entfernen'),
                        handler: async (_device, ctx) => {
                            if (
                                !(await ctx.showConfirmation(
                                    tr(
                                        `Remove ${settings.name} and its data points?`,
                                        `${settings.name} und seine Datenpunkte entfernen?`,
                                    ),
                                ))
                            ) {
                                return { refresh: 'none' };
                            }
                            return (await this.perform(ctx, () => this.adapter.removeDevice(id)))
                                ? { delete: id }
                                : { refresh: 'none' };
                        },
                    },
                ],
            });
        }
    }

    private async controlState(id: string): Promise<ioBroker.State> {
        return (
            (await this.adapter.getForeignStateAsync(id)) ?? {
                val: null,
                ack: true,
                ts: Date.now(),
                lc: Date.now(),
                from: `system.adapter.${this.adapter.namespace}`,
            }
        );
    }

    private async connectionForm(
        ctx: ActionContext,
        previous?: { name: string; address: string; recoverAddress: boolean },
    ): Promise<{ name: string; endpoint: Endpoint; recoverAddress: boolean } | undefined> {
        const separator = previous?.address.lastIndexOf(':') ?? -1;
        const data = await ctx.showForm(
            {
                type: 'panel',
                items: {
                    name: { type: 'text', label: tr('Device name', 'Gerätename') },
                    host: { type: 'text', label: tr('Hostname or IP address', 'Hostname oder IP-Adresse') },
                    port: { type: 'number', min: 1, max: 65535, label: 'Port' },
                    token: {
                        type: 'password',
                        label: previous ? tr('New token (optional)', 'Neuer Token (optional)') : 'Token',
                    },
                    ...(previous && {
                        recoverAddress: {
                            type: 'checkbox',
                            label: tr(
                                'Update address from verified phone check-ins',
                                'Adresse anhand geprüfter Telefonmeldungen aktualisieren',
                            ),
                        },
                    }),
                },
            },
            {
                title: previous
                    ? tr('Edit Tasker device', 'Tasker-Gerät bearbeiten')
                    : tr('Add Tasker device', 'Tasker-Gerät hinzufügen'),
                data: {
                    name: previous?.name ?? '',
                    host: previous?.address.slice(0, separator) ?? '',
                    port: previous ? Number(previous.address.slice(separator + 1)) : 1821,
                    token: '',
                    recoverAddress: previous?.recoverAddress ?? false,
                },
            },
        );
        if (!data) {
            return;
        }
        const host = String(data.host ?? '').trim();
        const port = Number(data.port);
        const token = String(data.token ?? '').trim();
        deviceUrl(host, port);
        if ((!previous || token) && !tokenPattern.test(token)) {
            throw new Error('Enter the 64-character token from Tasker.');
        }
        return {
            name: String(data.name ?? '').trim() || host,
            endpoint: { host, port, token },
            recoverAddress: data.recoverAddress === true,
        };
    }

    private async taskForm(ctx: ActionContext, id: string, selected: string[]): Promise<void> {
        const tasks = await this.adapter.listTasks(id);
        if (!tasks.length) {
            if (selected.length) {
                if (
                    await ctx.showConfirmation(
                        tr(
                            'Tasker reported no named tasks. Remove the saved task buttons?',
                            'Tasker meldet keine benannten Tasks. Gespeicherte Task-Schaltflächen entfernen?',
                        ),
                    )
                ) {
                    await this.adapter.configureTasks(id, []);
                }
            } else {
                await ctx.showMessage(tr('Tasker reported no named tasks.', 'Tasker meldet keine benannten Tasks.'));
            }
            return;
        }
        const items: Record<string, ConfigItemAny> = {
            note: {
                type: 'staticText',
                text: tr(
                    'Select the Tasker tasks to expose as ioBroker buttons.',
                    'Wähle die Tasker-Tasks aus, die als ioBroker-Schaltflächen verfügbar sein sollen.',
                ),
            },
        };
        const selection: Record<string, boolean> = {};
        for (const name of tasks) {
            const key = `task_${taskId(name)}`;
            items[key] = { type: 'checkbox', label: name, newLine: true };
            selection[key] = selected.includes(name);
        }
        const data = await ctx.showForm(
            { type: 'panel', items },
            { data: selection, title: tr('Configure tasks', 'Tasks konfigurieren') },
        );
        if (data) {
            await this.adapter.configureTasks(
                id,
                tasks.filter(name => data[`task_${taskId(name)}`] === true),
            );
        }
    }

    private async showProject(ctx: ActionContext, id: string): Promise<void> {
        const project = this.adapter.getProjectStatus(id);
        if (!project || project.notice === 'adapter') {
            await ctx.showMessage(
                project?.notice === 'adapter'
                    ? projectReasons.adapter
                    : tr(
                          'Waiting for the device to report its project version.',
                          'Das Gerät muss seine Projektversion noch melden.',
                      ),
            );
            return;
        }
        const reason = project.notice
            ? projectReasons[project.notice]
            : tr('The project is current.', 'Das Tasker-Projekt ist aktuell.');
        await this.showProjectImport(ctx, id, project.version, reason);
    }

    private async sendProject(ctx: ActionContext, id: string): Promise<void> {
        const path = await this.withProgress(ctx, tr('Sending Tasker project', 'Tasker-Projekt wird gesendet'), () =>
            this.adapter.sendProject(id),
        );
        await ctx.showMessage(tr(`Saved on the phone as ${path}.`, `Auf dem Handy unter ${path} gespeichert.`));
    }

    private async withProgress<T>(
        ctx: ActionContext,
        title: ioBroker.StringOrTranslated,
        action: () => Promise<T>,
    ): Promise<T> {
        const progress = await ctx.openProgress(title, { indeterminate: true });
        try {
            const operation = action().then(value => ({ value }));
            for (;;) {
                const result = await Promise.race([operation, delay(progressIntervalMs, undefined, { ref: false })]);
                if (result !== undefined) {
                    return result.value;
                }
                await progress.update({ indeterminate: true });
            }
        } finally {
            await progress.close();
        }
    }

    private async showProjectImport(
        ctx: ActionContext,
        id: string,
        installedVersion: number,
        reason: { en: string; de: string },
    ): Promise<void> {
        const canSend = this.adapter.canSendProject(id);
        const result = await ctx.showForm(
            {
                type: 'panel',
                items: {
                    reason: {
                        type: 'staticText',
                        text: tr(
                            `Installed project v${installedVersion}, bundled v${taskerProjectVersion}. ${reason.en}`,
                            `Installiertes Projekt v${installedVersion}, mitgeliefert v${taskerProjectVersion}. ${reason.de}`,
                        ),
                    },
                    download: downloadLink(
                        taskerProjectDownloadUrl,
                        tr(
                            `Download Tasker.prj.xml (v${taskerProjectVersion})`,
                            `Tasker.prj.xml (v${taskerProjectVersion}) herunterladen`,
                        ),
                    ),
                    ...(!canSend && {
                        sendRequirement: {
                            type: 'staticText',
                            newLine: true,
                            text: tr(
                                'To send the XML directly, install the compatible handler using Handler update if available.',
                                'Für den direkten Versand den passenden Handler über „Handler-Update“ installieren, sofern verfügbar.',
                            ),
                        },
                    }),
                    removeProject: {
                        type: 'staticText',
                        newLine: true,
                        text: tr(
                            '1. Download or send the new XML first. Back up any custom contents in the old ioBroker project. In Tasker, long-press its ioBroker tab and choose Delete, then Delete Contents.',
                            '1. Die neue XML zuerst herunterladen oder ans Handy senden. Eigene Inhalte im alten ioBroker-Projekt vorher sichern. In Tasker den alten ioBroker-Reiter lange drücken und Delete, dann Delete Contents wählen.',
                        ),
                    },
                    importProject: {
                        type: 'staticText',
                        newLine: true,
                        text: tr(
                            '2. Long-press the home tab in Tasker and choose Import Project. Select the new XML. If it is missing from the list, copy it to Tasker/projects.',
                            '2. In Tasker den Haus-Reiter lange drücken und Import Project wählen. Die neue XML auswählen. Falls sie in der Liste fehlt, nach Tasker/projects kopieren.',
                        ),
                    },
                    setup: {
                        type: 'staticText',
                        newLine: true,
                        text: tr(
                            '3. Enable the ioBroker HTTP profile, run ioBroker Setup and apply the changes.',
                            '3. Das Profil ioBroker HTTP aktivieren, ioBroker Setup ausführen und die Änderungen übernehmen.',
                        ),
                    },
                    reload: {
                        type: 'staticText',
                        newLine: true,
                        text: tr(
                            '4. In ioBroker, install the handler update if offered, then choose Load tasks.',
                            '4. In ioBroker das Handler-Update installieren, sofern angeboten, und anschließend Tasks laden wählen.',
                        ),
                    },
                },
            },
            {
                title: tr('Tasker project update', 'Tasker-Projekt aktualisieren'),
                ...(canSend
                    ? {
                          data: {},
                          ignoreApplyDisabled: true,
                          buttons: [{ type: 'apply', label: sendProjectLabel }, 'close'],
                      }
                    : { buttons: ['close'] }),
            },
        );
        if (result && canSend) {
            await this.perform(ctx, () => this.sendProject(ctx, id));
        }
    }

    private async showDownload(
        ctx: ActionContext,
        title: ioBroker.StringOrTranslated,
        href: string,
        label: ioBroker.StringOrTranslated,
    ): Promise<void> {
        await ctx.showForm(
            {
                type: 'panel',
                items: { download: downloadLink(href, label) },
            },
            { title, buttons: ['close'] },
        );
    }

    private async perform(ctx: ActionContext, action: () => Promise<void>): Promise<boolean> {
        try {
            await action();
            return true;
        } catch (error) {
            if (error instanceof TaskerProjectImportRequiredError) {
                await this.showProjectImport(ctx, error.deviceId, error.installedVersion, projectReasons.handler);
            } else {
                await ctx.showMessage(error instanceof Error ? error.message : String(error));
            }
            return false;
        }
    }

    private async refresh(
        ctx: ActionContext,
        action: () => Promise<void>,
        refresh: DeviceRefresh = 'devices',
    ): Promise<{ refresh: DeviceRefresh }> {
        return { refresh: (await this.perform(ctx, action)) ? refresh : 'none' };
    }
}
