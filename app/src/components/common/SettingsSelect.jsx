import { SelectMenu } from './SelectMenu';

// The select of the settings pages: a SelectMenu at full width in a smaller type. A value that is none of the
// options shows the first one.
export const SettingsSelect = ({ value, onChange, options, disabled, placeholder }) => {
  const known = options.some((option) => String(option.value) === String(value));
  return (
    <SelectMenu
      className="w-full"
      compact
      value={known ? value : options[0]?.value}
      onChange={onChange}
      options={options}
      disabled={disabled}
      placeholder={placeholder}
    />
  );
};
