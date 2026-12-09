import { useState, useEffect } from 'react';

export const useToast = () => {
  const [toast, setToast] = useState(null);

  // Auto-dismiss toast; one with a button stays longer, so that there is time to use it
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), toast.action ? 8000 : 4000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  return { toast, setToast };
};
