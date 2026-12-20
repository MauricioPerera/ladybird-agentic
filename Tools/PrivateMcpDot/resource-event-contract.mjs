export const resourceEventName = "ladybird.resource.updated";
export const resourceEventTopic = "ladybird.resources";
export class ResourceEventFailure extends Error {
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}

export function resourceEventFilter(value) {
    return (
        !!value &&
        value.topic === resourceEventTopic &&
        typeof value.containerId === "string" &&
        /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.containerId) &&
        typeof value.resourceUri === "string" &&
        value.resourceUri.length <= 512 &&
        Object.keys(value).every(key => ["topic", "containerId", "resourceUri"].includes(key)) &&
        (value.resourceUri === "ladybird://tabs" ||
            value.resourceUri === "ladybird://downloads/container/" + value.containerId ||
            /^ladybird:\/\/(?:console|notifications)\/tab\/(0|[1-9][0-9]*)$/.test(value.resourceUri))
    );
}

export function resourceEventEnvelope(scope, value) {
    return (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === 6 &&
        Object.keys(value).every(key =>
            [
                "source",
                "tipo",
                "resourceUri",
                "containerId",
                "recipient_subscription_id",
                "recipient_generation",
            ].includes(key)
        ) &&
        value?.source === "ladybird" &&
        value.tipo === "native_resource_updated" &&
        value.resourceUri === scope.resource_uri &&
        value.containerId === scope.container_id &&
        value.recipient_subscription_id === scope.id &&
        value.recipient_generation === scope.generation
    );
}
