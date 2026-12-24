declare global {
    namespace ioBroker {
        interface AdapterConfig {
            pollInterval: number;
            phoneReceiverPort?: number;
        }
    }
}

export {};
