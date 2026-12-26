import React, { useRef } from 'react';
import { Upload } from 'lucide-react';

export interface FileUploadButtonProps {
  label: string;
  accept?: string;
  disabled?: boolean;
  statusId?: string;
  onSelectFile: (file: File) => void | Promise<void>;
  className?: string;
}

export const FileUploadButton: React.FC<FileUploadButtonProps> = ({
  label,
  accept,
  disabled = false,
  statusId,
  onSelectFile,
  className,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);

  const handleButtonClick = () => {
    if (disabled) return;
    inputRef.current?.click();
  };

  const handleInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (inputRef.current) {
      inputRef.current.value = '';
    } else {
      event.target.value = '';
    }
    if (file) {
      void onSelectFile(file);
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-describedby={statusId || undefined}
        onClick={handleButtonClick}
        className={
          className ??
          'cursor-pointer inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0'
        }
      >
        <Upload className="w-3.5 h-3.5" aria-hidden="true" />
        <span>{label}</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        className="hidden"
        onChange={handleInputChange}
      />
    </>
  );
};
