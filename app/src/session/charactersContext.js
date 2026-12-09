import { createContext, useContext } from 'react';

// Whether finding anime characters is on and ready (the backend's status.characters_ready). False until the status
// says so, for everyone: while it is false, nothing about characters is shown anywhere but in Settings.
export const CharactersReadyContext = createContext(false);

export const useCharactersReady = () => useContext(CharactersReadyContext);
