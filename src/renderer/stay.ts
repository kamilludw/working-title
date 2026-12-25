import { createContext } from 'react'

/**
 * Keeps what is in sight where it is when something in it `opens`: at the end, the transcript would go on to the new end.
 * Once that is closed again at the end, it does.
 */
export const StayContext = createContext((_opens: boolean) => {})
